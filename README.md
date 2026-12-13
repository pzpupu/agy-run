<div align="center">

<img src="assets/logo.svg" alt="agy-run logo" width="76" />

# agy-run

**Zero-dependency, zero-config Antigravity side-panel launcher for `package.json`, `Makefile`, `pyproject.toml`, `Cargo.toml`, JetBrains IDEA, and VS Code configs**

[![Release](https://img.shields.io/github/v/release/pzpupu/agy-run?style=flat-square&logo=github&logoColor=white&label=release&color=2563EB&labelColor=0F172A)](https://github.com/pzpupu/agy-run/releases)
[![npm](https://img.shields.io/npm/v/agy-run?style=flat-square&logo=npm&logoColor=white&color=CB3837&labelColor=0F172A)](https://www.npmjs.com/package/agy-run)
[![CI](https://img.shields.io/github/actions/workflow/status/pzpupu/agy-run/ci.yml?branch=main&style=flat-square&logo=githubactions&logoColor=white&label=CI&labelColor=0F172A)](https://github.com/pzpupu/agy-run/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-22C55E?style=flat-square&labelColor=0F172A)](LICENSE)
<br />
[![Antigravity 2.0+](https://img.shields.io/badge/Antigravity-2.0%2B-6366F1?style=flat-square&labelColor=0F172A)](#compatibility)
[![Node.js >= 20](https://img.shields.io/badge/node-%3E%3D20-22C55E?style=flat-square&logo=node.js&logoColor=white&labelColor=0F172A)](#quick-start)
[![Runtime Deps 0](https://img.shields.io/badge/runtime%20deps-0-38BDF8?style=flat-square&labelColor=0F172A)](#architecture)
[![Platform](https://img.shields.io/badge/platform-macOS%20%7C%20Linux%20%7C%20Windows-64748B?style=flat-square&labelColor=0F172A)](#compatibility)

English · [简体中文](README.zh-CN.md) · [Quick Start](#quick-start) · [Features](#features) · [Security](SECURITY.md) · [Changelog](CHANGELOG.md)

</div>

---

**`agy-run`** turns your project's `package.json`, `Makefile`, `justfile`, `Taskfile.yml`, `pyproject.toml`, `Cargo.toml`, `go.mod`, `pom.xml`, `build.gradle`, `deno.json`, `composer.json`, `pubspec.yaml`, `compose.yml`, **JetBrains / IntelliJ IDEA** run configs (`.run/*.run.xml`, `.idea/`), and **VS Code** configs (`.vscode/tasks.json`, `launch.json`) into a clean, tactile **Google Antigravity** auxiliary side panel—with **zero config required, zero MCP servers, zero global Rules, zero Skills, zero runtime dependencies, and zero background network calls**.

<p align="center">
  <img src="assets/demo.gif" alt="agy-run zero-config workflow demo: auto-discovered package.json scripts, live ANSI logs, URL detection, AI debug handoff, and Dark mode" width="94%" />
</p>

<details>
<summary>Static Light &amp; Dark Side Panel Previews</summary>
<br />
<p align="center">
  <img src="assets/preview-light.png" alt="agy-run side panel in Light mode" width="46%" />
  &nbsp;&nbsp;
  <img src="assets/preview-dark.png" alt="agy-run side panel in Dark mode" width="46%" />
</p>
</details>

## Why `agy-run`?

| Plugin Surface | What `agy-run` Ships | Prompt / Context Cost |
| :--- | :--- | :--- |
| **UI Sidecar (`1`)** | Antigravity-native split/stacked workbench, adaptive multi-column card grid, live ANSI console, URL detection, external process control | `0 tokens` when idle |
| **`SessionStart` Hook (`1`)** | Returns `{}` when no task is active/failed; injects 1 compact status + log path line only when needed | `0 tokens` on idle projects |
| **MCP / Rules / Skills (`0`)** | None — the model inspects ANSI-stripped `0600` log files directly with built-in `read_file` | `0` persistent prompt tax |

## Quick Start

**Requirements:** Node.js `>= 20` (zero `npm install`, zero build step).

### One-Line Install (Recommended)

Installs runtime files into `~/.gemini/config/plugins/agy-run` and runs strict manifest validation if the `agy` CLI is available:

**macOS / Linux:**
```bash
curl -fsSL https://raw.githubusercontent.com/pzpupu/agy-run/main/install.sh | sh
```

**Windows (PowerShell):**
```powershell
irm https://raw.githubusercontent.com/pzpupu/agy-run/main/install.ps1 | iex
```

**Cross-Platform (npm / `npx`, no `git` required):**
```bash
npx -y agy-run install
```

> [!TIP]
> **Enable in Antigravity Desktop / IDE:** Open **Customizations → Installed**, ensure **`agy-run`** is enabled, and open the **`agy-run`** tab in the right auxiliary pane.
>
> **Verify installation anytime:**
> ```bash
> npx -y agy-run doctor
> # or locally without network:
> node ~/.gemini/config/plugins/agy-run/scripts/install.mjs doctor
> ```

<details>
<summary>More installation methods (direct git clone, local clone, <code>agy</code> CLI, project-scoped team install, dev symlink, ask Antigravity to install)</summary>

#### Direct Clone into Antigravity Plugins Directory
```bash
# macOS / Linux
git clone https://github.com/pzpupu/agy-run.git ~/.gemini/config/plugins/agy-run
```

```powershell
# Windows (PowerShell)
git clone https://github.com/pzpupu/agy-run.git "$env:USERPROFILE\.gemini\config\plugins\agy-run"
```

#### Local Clone + Installer CLI
```bash
git clone https://github.com/pzpupu/agy-run.git
cd agy-run
node scripts/install.mjs install
```

#### Official `agy` CLI
```bash
git clone https://github.com/pzpupu/agy-run.git
agy plugin validate --strict ./agy-run
agy plugin install ./agy-run
agy plugin enable agy-run
```

#### Project-Scoped Install (Share in a Team Repo)
Installs into `<repo>/.agents/plugins/agy-run`:
```bash
npx -y agy-run install --project /path/to/your-repo
# or from a local clone:
node scripts/install.mjs install --project /path/to/your-repo
```

#### Development Symlink Mode
UI edits apply immediately on panel refresh:
```bash
node scripts/install.mjs install --link
```

#### Ask Antigravity to Install It
Paste this prompt into Antigravity:
```text
Clone https://github.com/pzpupu/agy-run.git to ~/.gemini/config/plugins/agy-run, run `node ~/.gemini/config/plugins/agy-run/scripts/install.mjs doctor` to verify the setup, and give me the link to enable agy-run.
```

</details>

## Features

- **Multi-Ecosystem Zero-Config Auto-Discovery**: Works out of the box without `.vscode/tasks.json` by statically parsing workspace-root project manifests, detecting toolchains/package managers, classifying long-running dev/server commands into **Services** and one-shot commands into **Tasks**, disambiguating colliding cross-source labels (`pnpm: build` / `make: build`), hot-reloading on manifest edits, and yielding smoothly once `.vscode/tasks.json` is added (keeping running tasks visible and stoppable):
  - **Node / Deno / PHP**: `package.json` (`pnpm`/`bun`/`yarn`/`npm`, filtering lifecycle & paired `pre*`/`post*` hooks), `deno.json(c)`, `composer.json`.
  - **Task Runners**: `Makefile` / `GNUmakefile` (`.PHONY`, `##` doc comments, recipe previews, skipping pattern rules & file artifacts), `justfile` (skipping `[private]` and required-arg recipes), `Taskfile.yml`.
  - **Python (`pyproject.toml`)**: Detects `uv`/`poetry`/`pdm`/`pixi`/`rye`/`hatch`/`pipenv`/`.venv`, parses `poe`/`pdm`/`hatch`/`taskipy`/`rye`/`pixi` task tables, `[project.scripts]`/`[tool.poetry.scripts]`, plus Django `manage.py runserver`, `pytest`, `ruff`, and `mypy`.
  - **Rust / Go / Java / Flutter / Docker**: `Cargo.toml` (single crate, multi-`[[bin]]`, Cargo Workspaces, server-crate detection), `go.mod` (`cmd/*` & root `main.go`), `pom.xml` (`./mvnw` + Spring Boot / Quarkus), `build.gradle(.kts)` (`./gradlew` + `bootRun`), `pubspec.yaml` (Flutter/Dart), and `compose.yml` / `docker-compose.yml`.
- **JetBrains / IntelliJ IDEA Run Configurations**: Automatically reads `.run/*.run.xml`, `.idea/runConfigurations/*.xml`, and `.idea/workspace.xml` (`RunManager`, skipping `default` templates and `temporary` entries) with live file watching—supporting Spring Boot, Java Application, Maven, Gradle, Shell Script, npm, Node.js, Go, Python / Django / Flask / FastAPI, Cargo, Makefile, Docker Compose, Flutter/Dart, and `CompoundRunConfigurationType` stacks.
- **Full VS Code Config Support**: Parses `.vscode/tasks.json` and `.vscode/launch.json` with JSONC comments/trailing commas, variable expansion (`${workspaceFolder}`, `${env:...}`, `${input:...}`), platform overrides (`osx`/`linux`/`windows`), `dependsOn` deduplication, `problemMatcher.background` readiness detection, `compounds`, and launch runners (Go, Flutter/Dart, Node, Python, Chrome/Edge/Firefox URL openers).
- **Antigravity-Native Dual-Column Split & Adaptive Layout**: Defaults to a native side-by-side split layout on wide panels (wide left live log console + compact right task sidebar with a draggable divider) and stays full-width with no empty log pane when idle. Toggle between **Split** and **Stacked** layouts from the top-right switcher (persisted in `localStorage`, with automatic stacked fallback below `540px`). Wide task lists automatically adapt into a 2–4 column CSS container-query grid with paired single-item sections and smooth 2D FLIP reorder animations.
- **Active-First Sorting, Tactile UI & Custom Tooltips**: Running/starting tasks smoothly float to a top **Running** group with anti-flicker restart protection. Features elevated keycap tiles, left-aligned section counts (`Stacks (1)`), viewport-aware custom hover tooltips across every button, `--ar-*` CSS variable isolation for Light/Dark host themes, `en` / `zh-CN` auto-localization, and compact `agy-run(n)` / `快捷命令(n)` tab pill titles.
- **38px Live Console & In-Place Placeholder**: ANSI color rendering, stderr-only filter, drag-to-resize & double-click full-width/height expand, narrow-width non-overlapping console bar, centered empty-log placeholder with in-place **Start** button, clickable workspace source file links (`file:line` → opens in Antigravity's `fileView`), and one-click AI log attachment or debug chat fork.
- **Detected Local URLs**: Automatically extracts `localhost` / `127.0.0.1` URLs from output or listening sockets, with one-click Open in Browser and Copy URL (with check feedback).
- **Low-Intrusion Agent Awareness**:
  - Automatically syncs a compact live status capsule above the chat composer while tasks are active or failing (and removes it automatically when idle).
  - Mirrors ANSI-stripped logs to `0600` plain-text files and injects a single compact `SessionStart` summary only when tasks are running or failed—zero overhead on idle workspaces.
- **External & Unmanaged Process Adoption (macOS / Linux)**: Automatically detects matching tasks started by Agents or external terminals as well as unmanaged listening servers / dev watchers inside the workspace, supports safe per-item stop, restart-to-attach logs, and lossless comment-preserving save into `.vscode/tasks.json`. Top-bar **Stop All** stops configured tasks only.
- **Clean Process-Tree & SSE Governance**: Unix process-group (`PGID`) cleanup prevents orphaned ports; dual-layer visibility-aware SSE connection capping (`MAX_SSE_CLIENTS = 4`) prevents Chromium's 6-connection HTTP/1.1 pool from stalling.

## Maintenance & Lifecycle

| Action | Command |
| :--- | :--- |
| **Health diagnostics** | `node ~/.gemini/config/plugins/agy-run/scripts/install.mjs doctor` *(or `npx -y agy-run doctor`)* |
| **Check for updates (read-only)** | `node ~/.gemini/config/plugins/agy-run/scripts/install.mjs update --check` |
| **Update to latest** | `npx -y agy-run@latest install` *(or `node ~/.gemini/config/plugins/agy-run/scripts/install.mjs update`)* |
| **Check install & Sidecar status** | `node ~/.gemini/config/plugins/agy-run/scripts/install.mjs status` *(or `npx -y agy-run status`)* |
| **Clean uninstall** | `node ~/.gemini/config/plugins/agy-run/scripts/install.mjs uninstall` *(or `npx -y agy-run uninstall`)* |

> In a local clone, `./install.sh <subcommand>` (macOS/Linux) and `.\install.ps1 <subcommand>` (Windows) forward all subcommands above.

## Compatibility

| Environment | Sidecar Panel | Managed Tasks & Logs | External Process Discovery |
| :--- | :---: | :---: | :---: |
| **Antigravity Desktop / IDE (macOS)** | Full | Full (`PGID` cleanup) | Full (`ps` + `lsof`) |
| **Antigravity Desktop / IDE (Linux)** | Full | Full (`PGID` cleanup) | Full (`ps` + `/proc` + `lsof`) |
| **Antigravity Desktop / IDE (Windows)** | Full | Full (`taskkill /T /F`) | Degrades gracefully (managed tasks only) |
| **Antigravity CLI (`agy`)** | N/A (no aux pane) | Hook fail-open (`{}`) | N/A |

## Architecture

| Component | Path | Role |
| :--- | :--- | :--- |
| **Plugin Manifest** | [`plugin.json`](plugin.json) | Official Antigravity metadata passing `agy plugin validate --strict` |
| **UI Sidecar** | [`sidecars/runner/`](sidecars/runner/) | Loopback `127.0.0.1` HTTP + SSE server and zero-build modular UI (`index.html`, `styles.css`, `i18n.js`, `view-model.js`, `app.js`) |
| **Core Engine** | [`lib/`](lib/) | JSONC & TOML parsers, multi-ecosystem project discovery, VS Code & JetBrains IDEA config compilers, PGID process manager, external process discovery, runtime bridge |
| **Session Hook** | [`hooks.json`](hooks.json) → [`scripts/session-start.mjs`](scripts/session-start.mjs) | `<50ms` fail-open `SessionStart` status injection (zero output when idle) |
| **Installer CLI** | [`scripts/install.mjs`](scripts/install.mjs) | Cross-platform install, symlink dev mode, manual update, `doctor`, and safe uninstall |

## Security & Privacy

`agy-run` runs 100% locally with zero runtime dependencies, zero telemetry, loopback-only `127.0.0.1` binding, constant-time `X-Sidecar-Token` verification, frame-isolated zero-`innerHTML` UI, `0600` runtime/log files, symlink-checked file resolution, and multi-factor verification before terminating external processes. See [SECURITY.md](SECURITY.md) for the full security model and vulnerability reporting policy.

## Development

```bash
npm test          # Run unit, linkage, UI view-model, and installer tests
npm run validate  # Run `agy plugin validate --strict .`
npm run doctor    # Run local installation & runtime health checks
```

Contributions are welcome — see [CONTRIBUTING.md](CONTRIBUTING.md).

## License

[MIT](LICENSE) © 2026 pzpupu
