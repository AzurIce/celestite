# Celestite

Electron + SolidJS + TypeScript (+ 预留 Rust workspace) 桌面应用骨架，针对 NixOS 开发环境配置。

## 粘贴图片

在 Markdown 或 Notist 编辑器中用 `Ctrl+V`（macOS 用 `⌘V`）粘贴截图或图片。Celestite 会把图片保存到当前知识库的 `.celestite/assets/`，并在光标处插入相对于笔记的图片链接。

在 **Settings → Files → Pasted images** 中可以选择已有文件夹，或输入相对于知识库根目录的路径，例如 `assets/images`。首次粘贴时会自动创建目录。清空设置后，图片保存在各自笔记所在的目录。撤销粘贴会移除链接，已保存的图片仍保留在磁盘上。

## 代码高亮

Notist、Markdown 和纯文本编辑器内置 Tree-sitter 高亮，离线打开即可使用。Celestite 按文件名、后缀和脚本首行识别语言，包括 `Dockerfile`、`Makefile`、`go.mod`、`go.work`、`COMMIT_EDITMSG` 和无后缀的 Python 脚本。笔记里的代码块用 `not`、`md`、`html`、`js`、`sql` 等标记选择语法。HTML 和 Vue 组件内的脚本与样式会继续按各自的语言高亮，例如 `<script lang="ts">` 和 `<style lang="scss">`。

在 **Settings → Editor → Code highlighting** 选择仅本地语法 **Syntax**、语法加语义 **Combined**（默认）或仅使用可用的语义结果 **Semantic**。没有可用的语言服务器时，三种模式都保留本地颜色。详见[高亮系统](docs/highlighting.md)。

## 目录结构

```text
celestite/
├── flake.nix                  # NixOS 开发环境（Electron + Node + Bun + Rust toolchain）
├── .envrc                     # direnv 自动加载 flake 与 CARGO_TARGET_DIR
├── Cargo.toml                 # Cargo workspace（预留，成员放在 crates/）
├── crates/                    # 未来 Rust 模块（napi-rs 或 sidecar）
├── resources/                 # 应用图标与静态资源
├── electron.vite.config.ts    # electron-vite 配置（main / preload / renderer）
└── src/
    ├── main/                  # Electron 主进程
    ├── preload/               # contextBridge 预加载脚本与 Window 类型声明
    ├── shared/                # Main / Preload / Renderer 共享 IPC 契约
    └── renderer/              # SolidJS 渲染进程
```

## NixOS 开发

进入 `nix develop`（或通过 `direnv allow` 自动加载）：

```sh
bun install
bun run dev
```

NixOS 说明：

- `flake.nix` 在 `devShell` 中提供 `pkgs.electron`，并设置 `ELECTRON_SKIP_BINARY_DOWNLOAD=1`、`ELECTRON_OVERRIDE_DIST_PATH` 与 `NIXOS_OZONE_WL=1`，避免 npm/bun 下载无法在 NixOS 运行的预编译二进制。
- `package.json` 中的 `electron` 版本与 `nixpkgs` 保持一致，仅用于 TypeScript 类型与 `electron-vite` 解析。

## 常用命令

```sh
bun run dev          # 启动 Electron + Vite HMR 开发模式
bun run typecheck    # 同时检查 node（main/preload）与 web（renderer）类型
bun run build        # 类型检查并构建到 out/
bun run preview      # 预览构建产物
bun run format       # Prettier 格式化
```

### 幻灯片预览

打开工作区内已保存的 Markdown 或 Notist 文稿，在编辑器工具栏点击放映按钮。Celestite 使用与语言服务器相同的工作区环境和 direnv 设置，从 PATH 查找 `notist`，并用 `notist slide dev --help` 检查版本。缺少命令或版本过旧时按钮呈灰色，悬停可查看原因并重新检测。

启动时执行 `notist slide dev <文稿> 0`，浏览器打开本机随机端口。悬停可再次打开链接，点击停止按钮或切换工作区会终止预览。预览读取保存到磁盘的内容，文稿的 Git 依赖需提前缓存。

在浏览器工具栏点击「同步关」或聚焦后按 Enter / 空格即可打开双向定位。单击 Notist 或 Markdown 源码会切页并高亮对应块，单击预览正文会在当前可见的同一文稿中定位到块首行。定位不会激活窗口、切换到其他稿件或自动保存。新打开的预览默认关闭同步，放映时暂停。若按钮不可用，请确认从 Celestite 启动了支持同步的 Notist。

未保存时仍可定位与编译快照对齐的源码行，新增块需保存后才会出现在预览里。代码块定位到围栏首行，空行就近匹配。
