# Celestite

最小 Tauri 2 + TypeScript + Vite 起点，不包含业务实现或前端框架。

## 开发

进入 `nix develop`（或通过 direnv 加载开发环境），然后执行：

```sh
bun install --cwd web
bun run --cwd web tauri dev
```

## 检查与构建

```sh
bun run --cwd web format
bun run --cwd web format:check
bun run --cwd web build
cargo check -j8
bun run --cwd web tauri build
```

- `src-tauri/`：Tauri 应用与 Rust 入口。
- `web/`：前端入口与工具配置。
- `flake.nix`：Rust、Bun 和 Tauri 系统依赖。
