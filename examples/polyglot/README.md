# Polyglot Config Showcase (`examples/polyglot`)

本目录用于集中预览 `agy-run` 侧边栏对全部 15 类配置的自动识别与顶栏「按配置种类 / 按任务类型」双模式切换效果，不随发布包分发，也不会干扰仓库根目录的 `.vscode/tasks.json`。

## 包含配置种类

- **VS Code**：`.vscode/launch.json`（单项启动、浏览器打开 URL 与组合栈）
- **JetBrains**：`.run/*.run.xml`（Node.js、Shell 与 Compound 组合栈）
- **多生态项目清单**：`package.json`、`Makefile`、`justfile`、`Taskfile.yml`、`pyproject.toml`、`Cargo.toml`、`go.mod`、`pom.xml`、`build.gradle.kts`、`deno.json`、`composer.json`、`pubspec.yaml`、`compose.yml`

## 查看方式

- 在 Antigravity 中直接以 `examples/polyglot` 为工作区打开，即可在侧边栏看到全部 15 类配置并切换顶栏分类模式。
- 目录内的 `server.mjs` 可直接通过 Node 启动（零依赖，默认监听 `127.0.0.1:5173`），用于实际体验运行态置顶、日志流与 URL 探测。
