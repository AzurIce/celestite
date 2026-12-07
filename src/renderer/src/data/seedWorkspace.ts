import type { NoteDocument } from "../types";

export const WORKSPACE_NAME = "celestite-vault";

export const SEED_FOLDERS: string[] = ["journal", "notes"];

export const SEED_DOCUMENTS: NoteDocument[] = [
  {
    id: "readme",
    name: "README.md",
    folder: "",
    savedContent: `# Celestite Workspace

Celestite 是一个本地优先的极简写作与笔记工具，基于 **CodeMirror 6** 统一文本底座构建。

## 界面原则

- **弱化色彩**：界面外壳仅使用纸感与石墨灰阶，让正文成为唯一视觉中心。
- **实时预览**：光标移出时自动隐藏 \`Markdown\` 语法符号，移入当前行即刻还原源码。
- **同构扩展**：侧边栏 Dock 与标签页编辑器均通过统一注册表扩展，底层共享 \`EditorState\` 与增量变更流。

> 提示：点击右下角状态栏的 Markdown 按钮，可原地切换为 VS Code 风格源码视图，并支持 Ctrl/Cmd+F 搜索替换与多光标编辑。

## 进度

- [x] NixOS + Electron + SolidJS 2 开发骨架
- [x] 通用 Dock / Ribbon 拖拽停靠系统
- [x] CodeMirror 6 统一底座（Live Preview + 通用文本兜底）
- [ ] 本地目录读写与 LSP 扩展接入`,
    content: `# Celestite Workspace

Celestite 是一个本地优先的极简写作与笔记工具，基于 **CodeMirror 6** 统一文本底座构建。

## 界面原则

- **弱化色彩**：界面外壳仅使用纸感与石墨灰阶，让正文成为唯一视觉中心。
- **实时预览**：光标移出时自动隐藏 \`Markdown\` 语法符号，移入当前行即刻还原源码。
- **同构扩展**：侧边栏 Dock 与标签页编辑器均通过统一注册表扩展，底层共享 \`EditorState\` 与增量变更流。

> 提示：点击右下角状态栏的 Markdown 按钮，可原地切换为 VS Code 风格源码视图，并支持 Ctrl/Cmd+F 搜索替换与多光标编辑。

## 进度

- [x] NixOS + Electron + SolidJS 2 开发骨架
- [x] 通用 Dock / Ribbon 拖拽停靠系统
- [x] CodeMirror 6 统一底座（Live Preview + 通用文本兜底）
- [ ] 本地目录读写与 LSP 扩展接入`,
  },
  {
    id: "architecture",
    name: "architecture.md",
    folder: "notes",
    savedContent: `# Electron 架构草案

## 进程边界

- **Main 进程**：管理窗口、文件系统、原生对话框以及后续 Rust / LSP 子进程。
- **Preload 脚本**：通过 \`contextBridge\` 暴露类型安全的 \`window.celestite\` 接口。
- **Renderer 进程**：SolidJS 2 渲染工作区外壳与 CodeMirror 6 编辑器。

\`\`\`ts
// 未来接入任意 LSP 只需向 CodeMirrorSurface 注入 Extension
const lspExt = createLspExtension({ id: doc.id, path });
\`\`\``,
    content: `# Electron 架构草案

## 进程边界

- **Main 进程**：管理窗口、文件系统、原生对话框以及后续 Rust / LSP 子进程。
- **Preload 脚本**：通过 \`contextBridge\` 暴露类型安全的 \`window.celestite\` 接口。
- **Renderer 进程**：SolidJS 2 渲染工作区外壳与 CodeMirror 6 编辑器。

\`\`\`ts
// 未来接入任意 LSP 只需向 CodeMirrorSurface 注入 Extension
const lspExt = createLspExtension({ id: doc.id, path });
\`\`\``,
  },
  {
    id: "typography",
    name: "typography.md",
    folder: "notes",
    savedContent: `# 排版与留白记录

## 阅读宽度

正文区最大宽度限制在 \`720px\`，保持舒适的阅读视距。

---

- 标题使用 500 字重，通过字号与行距建立层次，而非粗黑字重。
- 辅助信息统一退到次级灰与弱灰两档，避免干扰输入视线。
- 状态栏数字启用 \`tabular-nums\`，输入过程中行列号与字数不会左右抖动。`,
    content: `# 排版与留白记录

## 阅读宽度

正文区最大宽度限制在 \`720px\`，保持舒适的阅读视距。

---

- 标题使用 500 字重，通过字号与行距建立层次，而非粗黑字重。
- 辅助信息统一退到次级灰与弱灰两档，避免干扰输入视线。
- 状态栏数字启用 \`tabular-nums\`，输入过程中行列号与字数不会左右抖动。`,
  },
  {
    id: "changelog",
    name: "changelog.txt",
    folder: "notes",
    savedContent: `2026-12-08  Initialize Electron + SolidJS 2 + NixOS skeleton
2026-12-08  Build minimalist achromatic workspace shell & file tree
2026-12-08  Extract generic Dock / Ribbon view registry
2026-12-08  Introduce priority + fallback editor provider system
2026-12-08  Replace textarea placeholders with unified CodeMirror 6 core`,
    content: `2026-12-08  Initialize Electron + SolidJS 2 + NixOS skeleton
2026-12-08  Build minimalist achromatic workspace shell & file tree
2026-12-08  Extract generic Dock / Ribbon view registry
2026-12-08  Introduce priority + fallback editor provider system
2026-12-08  Replace textarea placeholders with unified CodeMirror 6 core`,
  },
  {
    id: "journal-dec",
    name: "2026-12.md",
    folder: "journal",
    savedContent: `# 2026 年 12 月记录

## 12-08

- 确定桌面端转向 Electron + SolidJS 2，并保留 NixOS flake 中的 Rust 工具链。
- 完成 CodeMirror 6 底座接入，通用文本走 VS Code 体验，Markdown 走 Obsidian Live Preview。`,
    content: `# 2026 年 12 月记录

## 12-08

- 确定桌面端转向 Electron + SolidJS 2，并保留 NixOS flake 中的 Rust 工具链。
- 完成 CodeMirror 6 底座接入，通用文本走 VS Code 体验，Markdown 走 Obsidian Live Preview。`,
  },
];
