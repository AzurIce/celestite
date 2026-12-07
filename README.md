# Celestite

Electron + SolidJS + TypeScript (+ 预留 Rust workspace) 桌面应用骨架，针对 NixOS 开发环境配置。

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
