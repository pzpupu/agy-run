# 快捷命令联动规则

当工作区包含 `.vscode/tasks.json` 或 `.vscode/launch.json` 且需要启动、重启、停止或排查项目服务时：

1. **优先复用共享面板进程**：使用 `agy-run_tasks` MCP 工具（`list_tasks` / `start_task` / `restart_task` / `stop_task` / `get_task_logs`），与右侧 [快捷命令](sidecar://agy-run/runner/) 面板共享同一组托管进程与实时日志，避免再用 `run_command` 重复拉起占用同一端口的后台服务。
2. **改代码后直接热重启验证**：修改前后端代码需重启服务验收时，调用 `restart_task` 等待服务重新就绪后再执行接口检查或浏览器验证；若服务启动失败，先调用 `get_task_logs` 读取报错栈再定位修改。
3. **适时给出面板入口**：首次在对话中替用户拉起项目服务，或用户希望手动查看/管控服务时，附带一次 [快捷命令](sidecar://agy-run/runner/) 面板胶囊链接。
