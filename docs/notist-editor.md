# Notist & Markdown 编辑器设计：三类编辑范式

Celestite 为 `.md`、`.markdown`、`.nmd` 和 `.notmd` 文档提供两个基于 CodeMirror 6 的视图。

- **Notist** 是默认视图。正文和示例使用本地 Notist Markdown 语法。外部 `notist lsp` 通过 `notist/editorDecor`、`notist/evalWidgets`、`notist/renderDocument`、`notist/readPackageAsset` 和 `notist/readVirtualDocument` 支持实时预览、组件求值、包资源和虚拟文档。
- **Markdown** 视图使用标准 Markdown 语法。实时预览、链接定位和编辑命令继续使用 `@codemirror/lang-markdown` 的 Lezer 树。

两个视图共享资源解析、表格控件及[本地高亮系统](highlighting.md)。Tree-sitter 根据围栏标记解析代码，独立 `.not` 文件与 `not` 围栏共用解析器。示例中的 Markdown 可以包含 Notist 调用，嵌套标题和图片保留源码。高亮独立于实时预览，LSP 未启动时也能使用。

## 一、核心原则

1. **只认 Markup 与 Notist，不支持原始 HTML 渲染**
   - 文档正文与表格使用标准 Markdown Markup（如 `![alt](path)`、GFM 表格）。
   - 尺寸、语义标注与页面元数据等轻量修饰使用 Notist 属性语法（例如行内 `@{ width: 320 } ![alt](path)` 或文档级 `@!Page { title: "...", description: "..." }`），不引入 `<img ...>`、`<div>` 等原始 HTML 透传。
   - 复杂排版（多图对比网格、带图注的卡片、数据驱动表格等）交由 Notist `.not` 函数与自定义组件解决。
   - 这样可以保证 Content IR 纯净、可移植、天然无 XSS，且无需维护 HTML 混合解析器与 sanitizer。

2. **Single Source of Truth（主文档是唯一真相）**
   - 无论视觉层如何做 Live Preview 或替换成交互控件，所有修改都以精确偏移量实时 `dispatch` 回主 CodeMirror 6 文档。
   - 撤销/重做（`Mod+Z` / `Mod+Shift+Z`）、文件脏状态、LSP `didChange` 增量同步、外部文件变更合并全部统一走主文档，不维护第二份状态。

3. **统一工作区与包级资源解析**
   - 相对路径图片基于当前文档所在目录解析，通过受限协议 `celestite-file://workspace/<relPath>` 加载，拒绝 `..` 越界与不安全协议（如 `javascript:`）。
   - 去中心化包资源（`celestite-file://workspace/_notist/pkgs/<slug>/...`，如 Git 缓存的 Web Component JS / WASM / 图片）严格通过 `notist/readPackageAsset` 经由 `PublishPlan` 授权白名单代理读取，永不直接暴露 `~/.cache/notist/git` 磁盘路径。
   - 外部 `https://` / `http://` 与 `data:image/` 直接透传。
   - 跳转定义（Go to Definition）命中 `notist-builtin:///` 或 `notist-git:///` 虚拟 URI 时，通过 `notist/readVirtualDocument` 在只读标签页中展示源码，不写入本地磁盘。

---

## 二、三类编辑范式

根据**源码与渲染结果之间的映射关系**，编辑器里的元素清晰地划分为三类：

| 编辑类型                     | 源码与视觉的关系                         | 典型元素                                                                          | 默认呈现                                          | 进入编辑方式                                                                                                            |
| ---------------------------- | ---------------------------------------- | --------------------------------------------------------------------------------- | ------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| **1. Markup（行内 / 块级）** | 1D 线性文本，1:1 对应                    | 标题、粗斜体、链接、列表/任务框、引用、分隔线、代码块、图片 `![alt](src)`         | 隐藏语法标记或替换为轻量行内元素                  | 光标移入该行或该元素区间即显露源码标记                                                                                  |
| **2. 求值 / DSL 块**         | 代码 → 渲染结果（单向求值，无法反写）    | Notist `#fn(...)`（含 `#table(...)`、Web Components）、`$$math$$`、Mermaid 代码块 | 替换为块级渲染结果；**Notist 块本体完全透传交互** | Notist 块通过**右上角 `</>` 图标**或键盘方向键移入展开源码卡片 + 下方 Live Preview Tray；数学块与错误态支持直接点击进入 |
| **3. 结构化编辑控件**        | 2D 结构化数据，与源码有严格 1:1 双向映射 | GFM Pipe 表格（`\| ... \|`）                                                      | **始终保持为被替换的交互式编辑控件**              | 点击任意单元格**原位编辑**；仅在点击右上角 **`</>` 源码图标**时切回整块源码                                             |

---

### 类型 1：Markup（1D Live Preview）

覆盖所有一维线性语法，不改变 CodeMirror 原生的逐行编辑流：

- **块级标记**：`#` 标题、`>` 引用、`---` 分隔线、`-` 列表圆点、`- [ ]` / `- [x]` 可点击任务复选框、围栏代码块。
- **行内标记**：`**strong**`、`*emph*`、`~~strike~~`、`` `code` ``、`[label](url)`、`[[wikilink]]`。
- **图片 `![alt](src)`**：
  - 光标在范围外时替换为 `<img>` 预览（自适应 `max-width: 100%; height: auto`，缺图时显示清晰占位提示）；点击图片或光标进入时还原为源码。
  - 在 Notist 中支持前置属性控制尺寸，例如 `@{ width: 320 } ![参考图](meta-level/ref.jpg)` 或 `@{ width: "50%" } ![...](...)`；`notist-core` 会将紧邻图片的行内 `@{ ... }` 合并进同一个 `WidgetSlotKind::Image`，`notist-html` / `notist-cli` / `notist-ssg` 安全透传 `width` / `height`。

相关实现：

- `Markdown` 视图：`src/renderer/src/editors/cm/markdownPreview.ts`
- `Notist` 视图：`src/renderer/src/editors/cm/notistPreview.ts`（装饰来自 `notist/editorDecor`，行内图片/公式来自 `notist/evalWidgets`）

---

### 类型 2：Notist 函数与 DSL 求值块

包括：

- Notist 块级表达式（`WidgetSlotKind::NotistBlockExpr`，例如 `#callout[...]`、`#chart(...)`、函数生成的 `#table(data)`）
- 数学块（`WidgetSlotKind::MathBlock`，`$$ ... $$`）
- Mermaid 围栏代码块（` ```mermaid `）

交互约定：

- **浏览 / 交互态**：
  - 整块替换为渲染结果（HTML / Web Component / SVG），通过高度缓存避免切换时滚动条跳动。
  - **Notist 块级表达式（`NotistBlockExpr`）本体不劫持鼠标事件**（`ignoreEvent() => true`），让 Shadow DOM Web Components、按钮、表单、画布交互与正文选字复制完全原生可用；hover 时右上角浮现与 Pipe 表格一致的 **`</>` 源码图标**。
  - 静态数学块（`MathBlock`）与求值错误态块（`NotistErrorWidget`）同时支持直接点击进入源码。
  - 行内表达式（`NotistInlineExpr`）通过 `event.composedPath()` 穿透检查 Shadow DOM 内的交互控件，避免点中组件内部按钮时误触编辑。
- **编辑态**：
  - 点击右上角 **`</>`**（或键盘方向键移入块范围）时，展开为等宽源码卡片，并在正下方挂载 **Live Preview Tray** 实时预览；编辑期间若出现中间语法错误，保留上一次成功预览并显示错误条，不闪烁崩溃。
  - 点击预览托盘右上角 **Done**、按 `Esc` 或将光标移出块范围，即可平滑收回到渲染控件。
- **与 Pipe 表格的区分**：即使某个 `#fn(...)` 的求值结果是一个 `<table>`，它本质仍是代码求值块（`NotistBlockExpr`），因此走“`</>` 展开源码 + 预览托盘”，而不是单元格反向编辑。

相关实现：

- Notist 求值块：`src/renderer/src/editors/cm/notistPreview.ts`
- Mermaid 块：`src/renderer/src/editors/cm/mermaidPreview.ts`

---

### 类型 3：结构化编辑控件（Pipe 表格特例）

GFM Pipe 表格把二维表格压扁成一维文本。如果每次点击都炸回纯源码，长链接/图片路径与多列 `|` 会导致严重折行和定位困难；如果在原生 `.cm-line` 里硬插行内图片，又无法跨行对齐列宽。因此 Pipe 表格作为**结构化编辑控件**单独建模：

1. **默认态：被替换的交互式 `<table>` 控件**
   - 保持规整的二维列对齐和单元格内图片展示。
   - **单单元格原位编辑**：点击任意 `<th>` / `<td>`，只将当前这一格切换为无边框自适应高度的 `<textarea>` 编辑该格源码，其他单元格和列宽保持不变。
   - **图片单元格编辑辅助**：如果当前编辑的单元格包含 `![alt](src)`，格子上方会保留实时图片缩略图预览，下方编辑标记文本。
   - **DOM 复用与 IME 友好**：输入同步写回主文档时，通过 CodeMirror 6 的 `WidgetType.updateDOM` 原位更新非激活单元格，不销毁当前 `<textarea>`，确保中文/日文 IME 组合输入与选区零中断。
   - **安全序列化**：写回主文档时自动把未转义的 `|` 转义为 `\|`，并将硬换行折叠为空格，避免破坏表格列结构。

2. **键盘流与结构操作**
   - `Tab` / `Shift+Tab` 在单元格间顺序跳转（末格按 `Tab` 自动追加新行并聚焦）；
   - `Enter` 移至下一行同列（末行自动追加新行）；
   - `ArrowUp` / `ArrowDown` 在表格首末行与主编辑器上下行之间无缝进出；
   - `Mod+Z` / `Mod+Shift+Z` 直接转发主编辑器撤销/重做栈；
   - hover / 编辑态右上角浮现轻量工具栏：列对齐循环（Auto / L / C / R）、增删行列（`+ Row` / `− Row` / `+ Col` / `− Col`）。

3. **右上角 `</>` 源码逃生舱**
   - 点击表格右上角 **`</>`** 图标，可将该表切换为**源码模式**：
     - 顶部操作条提供 **Table** 返回按钮（也支持按 `Esc` 或将光标移出源码块自动切回表格控件）；
     - 源码行采用**不折行 + 横向滚动**（`white-space: pre; overflow-x: auto`）的等宽卡片，避免管道符在 720px 正文宽度下乱折行；
     - 源码卡片下方附带只读 **Live Preview** 托盘。
   - 若在源码模式中把 `| --- |` 语法改坏，表格自动退化回普通文本行，修好后自动恢复为表格控件。

4. **双视图共享机制**
   - `src/renderer/src/editors/cm/tableModel.ts`：纯解析与最小增量编辑生成器（跳过围栏代码块与 `$$` 数学块，支持 `\|` 转义与行列/对齐变更）。
   - `src/renderer/src/editors/cm/tablePreview.ts`：共享的 CodeMirror 6 表格控件扩展。
     - `Markdown` 视图：使用纯 DOM 安全行内渲染器渲染单元格（粗体/斜体/删除线/行内代码/链接/`![alt](src)`）。
     - `Notist` 视图：复用 `notist/evalWidgets` 对 `WidgetSlotKind::Table` 的求值结果渲染单元格 HTML（原生支持 `#expr`、数学公式与 `@{ width: ... }` 图片）；在单元格刚修改完、异步求值尚未返回的短窗口内（`stale`），自动回退到客户端即时渲染，避免旧内容闪烁。

---

## 三、Nix 开发环境与 `notist` 联调

`flake.nix` 已引入 `notist`（`github:AzurIce/notist`）并加入默认 `devShell`，进入环境后 `notist` CLI（含 `notist lsp`）默认可用。

本地并行开发 `../notist` 时，可临时覆写输入测试最新改动：

```bash
nix develop --override-input notist path:../notist
```

或者直接将本地编译出的 `notist` 加入 `PATH` / 在 Celestite 设置中指向本地 `notist` 可执行路径。
