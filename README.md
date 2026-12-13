# agy-run · 快捷命令

将项目 `.vscode/tasks.json` 与 `.vscode/launch.json` 升级为 **Antigravity 双向联动工作台**：在右侧辅助面板一键启停与监控本地服务的同时，让 Antigravity Agent 通过共享 MCP 工具与生命周期钩子直接感知、重启并排查同一套运行中的服务进程。

## 核心联动能力

- **UI 面板 ↔ Agent 共享进程真相源（MCP Server）**：Sidecar 与内嵌 `agy-run_tasks` MCP Server 共享同一组受控子进程（`list_tasks`、`start_task`、`restart_task`、`stop_task`、`stop_all_tasks`、`get_task_logs`）。Agent 改完代码可直接调 `restart_task` 等待服务就绪，右侧面板实时亮灯并同步输出日志；用户在面板手动拉起的服务，Agent 也能直接查状态与日志，避免重复占端口。
- **开场自动状态感知（`SessionStart` Hook + 规则）**：新对话启动时若当前项目存在运行中或失败的托管服务，自动注入一行紧凑快照，Agent 开场即掌握已启动服务、端口与报错；无活跃任务时零上下文开销。
- **日志报错一键跳源码编辑器**：自动识别日志中的工作区文件路径与行号（Go/TS/JS/Dart/Python 等），点击直接通过 `toggleAuxPane` 在 Antigravity 侧边栏打开对应源码。
- **无打扰上下文引用与独立排错对话**：支持把日志选区或最近报错通过 `addArtifactComment` 挂成聊天输入框上方的上下文胶囊，也支持一键发给当前对话或通过 `startConversation` 新开独立后台对话专职排错。
- **本地服务 URL × 内置浏览器预览**：自动探测输出中的 `localhost` / `127.0.0.1` 地址，既可外部浏览器打开，也可一键交由 Antigravity 内置浏览器打开检查。
- **完整 VS Code 配置支持与干净进程树清理**：支持 JSONC、变量展开、平台覆写、`dependsOn` 并发去重、`problemMatcher.background` 就绪检测、`launch.json`（Go / Flutter / Dart / Chrome / Node / Python / `compounds`），Unix 下按独立进程组（PGID）彻底回收子进程树。

## 开发与本地安装

```bash
# 运行全部单元测试与联动集成测试
npm test

# 严格校验 Antigravity 插件结构（含 Sidecar、MCP、Hooks、Rules、Skills）
npm run validate

# 同步安装到本地 ~/.gemini/config/plugins/agy-run
npm run sync
```
