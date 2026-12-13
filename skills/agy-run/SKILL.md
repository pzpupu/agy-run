---
name: agy-run
description: >-
  Open the VS Code Tasks side panel or use its shared MCP tools to list, start,
  restart, stop, and inspect live logs of workspace services defined in
  .vscode/tasks.json and .vscode/launch.json.
---

# 快捷命令（VS Code Tasks）

**快捷命令**插件将 Antigravity 侧边栏面板（[快捷命令](sidecar://agy-run/runner/)）与 `agy-run_tasks` MCP Server 绑定到同一进程管理器，实现用户操作与 Agent 调用实时同步。

## Workflows

1. **Open or toggle the panel**: emit `[快捷命令](sidecar://agy-run/runner/)` so the user can open it in one click.
2. **Operate project services from chat**: call `agy-run_tasks` MCP tools (`list_tasks`, `start_task`, `restart_task`, `stop_task`, `stop_all_tasks`, `get_task_logs`) with the active workspace absolute path. The side panel immediately reflects live status, detected local URLs, and streaming logs.
3. **Bootstrap missing config**: if the workspace has no `.vscode/tasks.json` or `.vscode/launch.json`, inspect `Makefile`, `package.json`, `go.mod`, `pubspec.yaml`, or Docker Compose files and author a clean `.vscode/tasks.json` with `isBackground`, `dependsOn`, and `problemMatcher.background`.
