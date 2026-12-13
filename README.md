# VS Code Tasks for Antigravity

在 Antigravity 辅助面板中一键启动、停止、重启并监控当前项目 `.vscode/tasks.json` 与 `.vscode/launch.json` 配置的服务与命令。

## 核心特性

- **自动跟随工作区切换**：基于 Antigravity `sidecar_sdk` 实时感知当前对话工作区，切换项目自动切换任务列表，同时保留其他项目正在运行的后台服务状态。
- **零 Token 消耗与常驻保活**：独立本地 Sidecar 进程托管子进程，切换或关闭面板不中断已启动服务。
- **完整解析 `.vscode/tasks.json`**：支持 JSONC（注释与尾逗号）、`${workspaceFolder}`/`${env:...}`/`${input:...}` 变量展开、平台覆写（`osx`/`linux`/`windows`）、`dependsOn`/`dependsOrder` 依赖去重编排、`isBackground` + `problemMatcher.background.endsPattern` 就绪检测与原生复合任务。
- **兼容 `.vscode/launch.json`**：将 `go`、`dart`/`flutter`、`chrome`/`edge`（联动 `preLaunchTask` 打开浏览器）、`node`、`python` 及 `compounds` 组合栈映射为一键非调试快速启动。
- **干净终止进程树**：Unix 下基于独立进程组（PGID）终止子进程树，防止 `go run` / `npm run dev` 残留孤儿进程占用端口；Sidecar 退出时自动清理全部托管进程。
- **实时终端日志与对话联动**：SSE 流式输出、ANSI 颜色着色、本地 URL 自动识别一键打开、支持一键将报错日志发送到当前对话排查。

## 开发与本地安装

```bash
# 运行全部单元测试
npm test

# 校验 Antigravity 插件清单
npm run validate

# 同步安装到本地 ~/.gemini/config/plugins/vscode-tasks
npm run sync
```
