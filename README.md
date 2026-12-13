# agy-run · 快捷命令

将项目 `.vscode/tasks.json` 与 `.vscode/launch.json` 接入 Antigravity 右侧辅助面板的极简、低侵入启动工作台（零 MCP、零全局 Rules、零 Skills）。

## 核心能力

- **低侵入按需状态感知（`SessionStart` Hook + 纯文本日志镜像）**：空闲项目返回 `{}`（0 token 开销）；仅当当前项目存在运行中或失败任务时，新对话开场自动注入一行紧凑状态摘要及已剥离 ANSI 的本地日志文件路径，模型可直接用内置 `read_file` 排查并避免重复占端口。
- **默认自动同步状态胶囊与日志排查**：有运行中或失败任务时自动将状态摘要与日志路径同步为聊天输入框上方的上下文胶囊（随 SSE 实时刷新，全部空闲后自动移除）；控制台内支持引用选中日志、发送到当前对话或新建独立排查对话。
- **日志报错一键跳源码编辑器**：自动识别输出中的工作区文件路径与行号（Go/TS/JS/Dart/Python 等），点击通过 `toggleAuxPane` 在 Antigravity 侧边栏打开对应源码。
- **本地服务 URL × 内置浏览器预览**：自动探测输出中的 `localhost` / `127.0.0.1` 地址，支持系统浏览器打开或一键交由 Antigravity 内置浏览器查看。
- **外部进程自动识别与控制**：自动探测同工作区下由单/多对话 Agent 或系统终端启动的同名任务进程及监听端口，实时同步到面板、`SessionStart` 钩子与状态胶囊，支持一键停止外部进程树（绝不误杀宿主进程组）或重启接管完整实时日志。
- **完整 VS Code 配置支持与可靠连接/进程清理**：支持 JSONC、变量展开、平台覆写、`dependsOn` 并发去重、`problemMatcher.background` 就绪检测、`launch.json`（Go / Flutter / Dart / Chrome / Node / Python / `compounds`），Unix 下按独立进程组（PGID）彻底回收子进程树，服务端与前端双层治理 SSE 连接防止浏览器 HTTP/1.1 连接池耗尽。

## 开发与本地安装

```bash
# 运行全部单元测试与联动测试
npm test

# 严格校验 Antigravity 插件结构（Sidecar + Hooks）
npm run validate

# 同步安装到本地 ~/.gemini/config/plugins/agy-run（或直接软链接当前仓库目录）
npm run sync
```
