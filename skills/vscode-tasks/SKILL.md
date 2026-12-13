---
name: vscode-tasks
description: >-
  Open the VS Code Tasks side panel to launch, stop, or monitor project
  services from .vscode/tasks.json and .vscode/launch.json, or help create
  VS Code task definitions for the current workspace.
---

# VS Code Tasks Launcher

The **VS Code Tasks** plugin adds a live side-panel launcher (`Tasks`) in Antigravity that automatically tracks the current workspace's `.vscode/tasks.json` and `.vscode/launch.json` (including `dependsOn`, `isBackground` readiness detection, `compounds`, and live terminal logs) with zero token overhead.

## When the user wants to open the panel or launch services

1. Surface the side-panel pill directly so the user can open or toggle the panel in one click:

   [Tasks](sidecar://vscode-tasks/runner/)

2. If the current project does not yet have `.vscode/tasks.json` or `.vscode/launch.json` (or the user asks to configure one), inspect the project's existing build/run files (`Makefile`, `package.json`, `go.mod`, `pubspec.yaml`, `infra/compose.yaml`, etc.) and draft a clean `.vscode/tasks.json` with proper `isBackground`, `dependsOn`, and `problemMatcher.background` rules.
