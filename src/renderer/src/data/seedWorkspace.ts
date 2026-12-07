import type { NoteDocument } from "../types";

export const WORKSPACE_NAME = "celestite-vault";

export const SEED_FOLDERS: string[] = ["journal", "notes"];

export const SEED_DOCUMENTS: NoteDocument[] = [
  {
    id: "readme",
    name: "README.md",
    folder: "",
    title: "Celestite Workspace",
    savedContent: `Celestite 是一个本地优先的极简写作与笔记工具。

## 界面原则

- 弱化色彩：界面外壳仅使用纸感与石墨灰阶，让正文内容成为唯一视觉中心。
- 克制层级：用 1px 细线和微弱明度差区分区域，避免冗余卡片与阴影堆叠。
- 同构扩展：侧边栏控件与标签页编辑器均通过统一注册表扩展。`,
    content: `Celestite 是一个本地优先的极简写作与笔记工具。

## 界面原则

- 弱化色彩：界面外壳仅使用纸感与石墨灰阶，让正文内容成为唯一视觉中心。
- 克制层级：用 1px 细线和微弱明度差区分区域，避免冗余卡片与阴影堆叠。
- 同构扩展：侧边栏控件与标签页编辑器均通过统一注册表扩展。`,
  },
  {
    id: "architecture",
    name: "architecture.md",
    folder: "notes",
    title: "Electron 架构草案",
    savedContent: `## 进程边界

- Main 进程：管理窗口、文件系统、原生对话框以及后续 Rust 模块调用。
- Preload 脚本：通过 contextBridge 暴露类型安全的 window.celestite 接口。
- Renderer 进程：SolidJS 2 渲染工作区框架与插件化编辑器视图。`,
    content: `## 进程边界

- Main 进程：管理窗口、文件系统、原生对话框以及后续 Rust 模块调用。
- Preload 脚本：通过 contextBridge 暴露类型安全的 window.celestite 接口。
- Renderer 进程：SolidJS 2 渲染工作区框架与插件化编辑器视图。`,
  },
  {
    id: "typography",
    name: "typography.md",
    folder: "notes",
    title: "排版与留白记录",
    savedContent: `## 阅读宽度

正文区最大宽度限制在 720px，保持每行 60–75 个英文字符或 32–40 个中文字符的舒适视距。

## 字重与对比

- 标题使用 500 字重，通过字号与行距建立层次，而非粗黑字重。
- 辅助信息统一退到次级灰与弱灰两档，避免干扰输入视线。
- 状态栏数字启用 tabular-nums，输入过程中行列号与字数不会左右抖动。`,
    content: `## 阅读宽度

正文区最大宽度限制在 720px，保持每行 60–75 个英文字符或 32–40 个中文字符的舒适视距。

## 字重与对比

- 标题使用 500 字重，通过字号与行距建立层次，而非粗黑字重。
- 辅助信息统一退到次级灰与弱灰两档，避免干扰输入视线。
- 状态栏数字启用 tabular-nums，输入过程中行列号与字数不会左右抖动。`,
  },
  {
    id: "changelog",
    name: "changelog.txt",
    folder: "notes",
    title: "changelog",
    savedContent: `2026-12-08  Initialize Electron + SolidJS 2 + NixOS skeleton
2026-12-08  Build minimalist achromatic workspace shell & file tree
2026-12-08  Extract generic Dock / Ribbon view registry
2026-12-08  Introduce priority + fallback editor provider system`,
    content: `2026-12-08  Initialize Electron + SolidJS 2 + NixOS skeleton
2026-12-08  Build minimalist achromatic workspace shell & file tree
2026-12-08  Extract generic Dock / Ribbon view registry
2026-12-08  Introduce priority + fallback editor provider system`,
  },
  {
    id: "journal-dec",
    name: "2026-12.md",
    folder: "journal",
    title: "2026 年 12 月记录",
    savedContent: `## 12-08

- 确定桌面端转向 Electron + SolidJS 2，并保留 NixOS flake 中的 Rust 工具链。
- 打磨极简无色噪的编辑器框架与同构插件体系。`,
    content: `## 12-08

- 确定桌面端转向 Electron + SolidJS 2，并保留 NixOS flake 中的 Rust 工具链。
- 打磨极简无色噪的编辑器框架与同构插件体系。`,
  },
];
