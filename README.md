<div align="center">

<img src="assets/logo.svg" alt="agy-run logo" width="76" />

# agy-run

**Zero-config task launcher for Google Antigravity — minimalist, zero-intrusion, with automatic Agent awareness.**

[![Release](https://img.shields.io/github/v/release/pzpupu/agy-run?style=flat-square&logo=github&logoColor=white&label=release&color=2563EB&labelColor=0F172A)](https://github.com/pzpupu/agy-run/releases)
[![npm](https://img.shields.io/npm/v/agy-run?style=flat-square&logo=npm&logoColor=white&color=CB3837&labelColor=0F172A)](https://www.npmjs.com/package/agy-run)
[![CI](https://img.shields.io/github/actions/workflow/status/pzpupu/agy-run/ci.yml?branch=main&style=flat-square&logo=githubactions&logoColor=white&label=CI&labelColor=0F172A)](https://github.com/pzpupu/agy-run/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-22C55E?style=flat-square&labelColor=0F172A)](LICENSE)
<br />
[![Antigravity 2.0+](https://img.shields.io/badge/Antigravity-2.0%2B-6366F1?style=flat-square&labelColor=0F172A)](#compatibility)
[![Node.js >= 20](https://img.shields.io/badge/node-%3E%3D20-22C55E?style=flat-square&logo=node.js&logoColor=white&labelColor=0F172A)](#quick-start)
[![Runtime Deps 0](https://img.shields.io/badge/runtime%20deps-0-38BDF8?style=flat-square&labelColor=0F172A)](#minimalist-zero-intrusion-design)
[![Idle Token Cost 0](https://img.shields.io/badge/idle%20tokens-0-10B981?style=flat-square&labelColor=0F172A)](#minimalist-zero-intrusion-design)
[![Platform](https://img.shields.io/badge/platform-macOS%20%7C%20Linux%20%7C%20Windows-64748B?style=flat-square&labelColor=0F172A)](#compatibility)

English · [简体中文](README.zh-CN.md) · [Design](#minimalist-zero-intrusion-design) · [Agent Awareness](#automatic-agent-awareness) · [Quick Start](#quick-start) · [Ecosystems](#zero-config-discovery--ide-support) · [Security](SECURITY.md) · [Changelog](CHANGELOG.md)

</div>

---

**`agy-run`** brings your project's runnable services and commands into **Google Antigravity's** right auxiliary side panel—auto-discovering `package.json`, `Makefile`, `pyproject.toml`, `Cargo.toml`, `go.mod`, Maven/Gradle, **JetBrains**, and **VS Code** configs out of the box, with switchable **Task Type / Config Source** views and official colored brand icons, while keeping the model automatically aware of running services, ports, and failure logs with **zero idle token tax**.

<p align="center">
  <img src="assets/demo.gif" alt="agy-run workflow demo: switchable Task Type and Config Source menus, official colored brand icons, multi-ecosystem and JetBrains discovery, live ANSI logs, URL detection, and Dark mode" width="94%" />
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

---

## Minimalist, Zero-Intrusion Design

Most runner plugins bloat your agent's context window with MCP tool schemas, global prompt rules, and heavy dependencies. `agy-run` takes the opposite approach: **keep the footprint invisible until a service is actually running or failing.**

| Dimension | `agy-run` Footprint | Why It Matters |
| :--- | :---: | :--- |
| **MCP Servers / Rules / Skills** | **`0`** | Zero persistent system-prompt bloat; the model uses its native `read_file` tool directly |
| **Runtime Dependencies / Build** | **`0`** | Pure Node.js `>= 20` built-ins & vanilla browser JS — no `npm install`, no bundler |
| **Idle Context Cost** | **`0 tokens`** | Hook returns `{}` on idle workspaces; composer status capsule auto-removes when all tasks stop |
| **Background Network Calls** | **`0`** | 100% local loopback (`127.0.0.1`), zero telemetry, pure static manifest parsing |
| **Active Surface** | **`1` Sidecar + `1` Hook Script** | One local UI workbench + one `<50ms` fail-open hook script (`SessionStart` + turn-start `PreInvocation`) |
| **Repo Intrusion** | **None** | Works zero-config without touching your repository; never executes project CLIs during discovery |

---

## Automatic Agent Awareness

Without a single MCP server or manual copy-paste, the Agent automatically knows **what is already running, which localhost URLs are live, what just failed, and where the plain-text logs live**.

```mermaid
flowchart LR
  User["Side Panel / External Terminal"] --> Mgr["agy-run ProcessManager"]
  Mgr -->|"ANSI-stripped 0600 file"| Logs["Local Plain-Text Logs"]
  Mgr -->|"Active / failed only"| Capsule["Chat Composer Status Capsule"]
  Mgr -->|"Active / failed (<50ms)"| Hook["SessionStart + PreInvocation Hook"]
  Capsule --> Agent["Antigravity Agent"]
  Hook --> Agent
  Logs -->|"Native read_file"| Agent
  Agent -.->|"1-click logs / selection handoff"| User
```

### How the Four Passive Feedback Loops Work

1. **Live Composer Status Capsule (Active-Only)**
   Whenever any task or external workspace server is running or failing, `agy-run` automatically syncs a compact status capsule above Antigravity's chat composer (showing service names, detected ports, and log paths). Once all services stop, the capsule removes itself automatically.
2. **On-Demand `SessionStart` & Turn-Start `PreInvocation` Context (`<50ms`, Zero Noise)**
   At conversation start (`SessionStart`) and at the start of each turn (`PreInvocation`, strictly gated to `invocationNum === 0`), the hook queries the local Sidecar. Idle workspaces and unchanged turns receive `{}` (`0 tokens`, deduplicated per conversation via a SHA-256 fingerprint). When active or failed tasks exist and state changes mid-session (even with the side panel closed), it injects a single compact line—preventing the Agent from re-launching already-running ports:
   ```text
   [agy-run] Workspace demo-app | Running: api (ready, http://127.0.0.1:8080, log: .../api-a1b2c3.log) | Failed: test (exit 1, log: .../test-d4e5f6.log) | Inspect plain-text logs above with read_file; do not re-launch already-running services.
   ```
3. **Plain-Text Log Mirroring for Native `read_file`**
   All stdout/stderr streams are stripped of ANSI escape codes and atomically flushed (`0600` permissions) to local log files. The Agent inspects full stack traces directly with built-in `read_file`—zero MCP tools needed.
4. **Cross-Session External Process Awareness & One-Click Debug Handoff**
   On macOS/Linux, services started by the Agent (`run_command`) or another terminal in the same workspace are automatically detected and bound to their matching task cards (or listed under **Other Processes** with safe stop, restart-to-attach logs, and lossless save to `.vscode/tasks.json`). From the console bar, one click attaches logs or selected trace lines to the chat input, sends them to the current chat, or forks a clean debug conversation.

---

## Quick Start

**Requirement:** Node.js `>= 20` (no `npm install`, no build step).

### Install in One Command

**macOS / Linux:**
```bash
curl -fsSL https://raw.githubusercontent.com/pzpupu/agy-run/main/install.sh | sh
```

**Windows (PowerShell):**
```powershell
irm https://raw.githubusercontent.com/pzpupu/agy-run/main/install.ps1 | iex
```

**Cross-Platform (`npx`, no `git` required):**
```bash
npx -y agy-run install
```

> [!TIP]
> **Enable in Antigravity Desktop / IDE:** Open **Customizations → Installed**, confirm **`agy-run`** is enabled, and open the **`agy-run`** tab in the right auxiliary pane.
>
> Run **`npx -y agy-run doctor`** (or `node ~/.gemini/config/plugins/agy-run/scripts/install.mjs doctor`) anytime to verify installation, strict manifest validation, and Sidecar health.

<details>
<summary>More installation options (git clone, <code>agy</code> CLI, project-scoped team install, dev symlink, let Antigravity install)</summary>

#### Direct Git Clone
```bash
# macOS / Linux
git clone https://github.com/pzpupu/agy-run.git ~/.gemini/config/plugins/agy-run
```
```powershell
# Windows (PowerShell)
git clone https://github.com/pzpupu/agy-run.git "$env:USERPROFILE\.gemini\config\plugins\agy-run"
```

#### Local Clone / Official `agy` CLI
```bash
git clone https://github.com/pzpupu/agy-run.git
cd agy-run
node scripts/install.mjs install
# or via official CLI:
# agy plugin validate --strict . && agy plugin install . && agy plugin enable agy-run
```

#### Project-Scoped Install (Team Shared)
Installs into `<repo>/.agents/plugins/agy-run`:
```bash
npx -y agy-run install --project /path/to/your-repo
```

#### Development Symlink Mode
UI edits apply immediately on panel refresh:
```bash
node scripts/install.mjs install --link
```

#### Ask Antigravity to Install It
```text
Clone https://github.com/pzpupu/agy-run.git to ~/.gemini/config/plugins/agy-run, run `node ~/.gemini/config/plugins/agy-run/scripts/install.mjs doctor` to verify the setup, and give me the link to enable agy-run.
```

</details>

---

## Zero-Config Discovery & IDE Support

`agy-run` statically parses root project manifests and IDE run configs, detects your package manager/toolchain automatically, separates long-running **Services** from one-shot **Tasks**, disambiguates colliding names across multiple sources (`pnpm: build` / `make: build`), and hot-reloads live on file edits.

| Category | Recognized Files | Automatic Detection Highlights |
| :--- | :--- | :--- |
| **VS Code** | `.vscode/tasks.json`, `.vscode/launch.json` | JSONC comments & trailing commas, `${workspaceFolder}` / `${env:...}` / `${input:...}`, `osx`/`linux`/`windows` overrides, `dependsOn` dedupe, `problemMatcher.background`, `compounds`, Go / Flutter / Dart / Node / Python / browser URL runners |
| **JetBrains** | `.run/*.run.xml`, `.idea/runConfigurations/*.xml`, `.idea/workspace.xml` | IntelliJ IDEA, WebStorm, PyCharm, GoLand, RustRover, Android Studio — Spring Boot, Java, Maven, Gradle, Shell, npm, Node.js, Go, Python / Django / Flask / FastAPI, Cargo, Makefile, Docker Compose, Flutter / Dart & `CompoundRunConfigurationType` stacks; skips `default`/`temporary`; safe `argv` process execution |
| **Node / Deno / PHP** | `package.json`, `deno.json(c)`, `composer.json` | Auto-detects `pnpm` / `bun` / `yarn` / `npm` (`packageManager` > lockfiles > `npm`), skips noisy lifecycle & paired `pre*`/`post*` hooks |
| **Task Runners** | `Makefile`, `makefile`, `GNUmakefile`, `justfile`, `Taskfile.yml` | `.PHONY`, `##` / `#` doc comments, recipe previews; skips pattern rules, build artifacts, `[private]` & required-arg recipes |
| **Python** | `pyproject.toml` | Detects `uv` / `poetry` / `pdm` / `pixi` / `rye` / `hatch` / `pipenv` / `.venv`; parses `poe` / `pdm` / `hatch` / `taskipy` / `rye` / `pixi` tasks, console scripts, Django `manage.py runserver`, `pytest`, `ruff`, `mypy` |
| **Rust / Go** | `Cargo.toml`, `go.mod` | Single crate, multi-`[[bin]]` (path-deduplicated), Cargo Workspaces, server-crate detection; Go `cmd/*`, root `main.go`, `go test`/`build` |
| **Java / Mobile / Containers** | `pom.xml`, `build.gradle(.kts)`, `pubspec.yaml`, `compose.yml`, `docker-compose.yml` | `./mvnw` & `./gradlew` wrappers, Spring Boot / Quarkus, Flutter & Dart (`bin/<file>.dart`), `docker compose up` / `down` |

> [!NOTE]
> **Precedence:** Explicit `.vscode/tasks.json` overrides zero-config manifest auto-discovery (preserving any currently running auto-discovered task as stoppable until exited). `.vscode/launch.json` and JetBrains run configs load alongside both.
>
> **Missing your ecosystem or IDE?**
> - **Request support:** [Open an Ecosystem / IDE Support Request](https://github.com/pzpupu/agy-run/issues/new?template=ecosystem_support.yml) with a sample manifest and expected commands.
> - **Contribute a parser:** Add a zero-dependency static parser in [`lib/project-discovery.mjs`](lib/project-discovery.mjs) or [`lib/idea-config.mjs`](lib/idea-config.mjs) with unit tests — see [CONTRIBUTING.md](CONTRIBUTING.md).

---

## Workbench Highlights

- **Dual Category Views & Official Brand Badges** — Switch the topbar between **By Task Type** (`Stacks` / `Services` / `Tasks`) and **By Config Source** (`VS Code` grouping `tasks.json` & `launch.json`, `JetBrains`, and 13+ manifests) in one click with persisted preference and horizontal edge-fade scrolling; idle cards display crisp `18px` official colored brand logos with source hover tooltips that yield cleanly to Restart/Stop controls when running.
- **Antigravity-Native Dual-Column Split & Adaptive Grid** — Defaults to a side-by-side split layout on panels `>= 540px` (wide live console + compact task sidebar with draggable divider), hides empty log space when idle, toggles **Split / Stacked** in one click, and adapts wide task lists into a 2–4 column grid.
- **Active-First Sorting & Tactile UI** — Running and starting tasks smoothly float to the top **Running** section with 2D FLIP animations and restart anti-flicker; full Light/Dark host theme isolation (`--ar-*`), custom viewport-aware hover tooltips, `en` / `zh-CN` auto-localization, and `agy-run(n)` tab pills.
- **Live 38px ANSI Console & Source Jump** — Color ANSI output, `stderr`-only filter, drag/double-click expand, centered empty-log placeholder with in-place **Start**, and clickable `file:line` links opening directly in Antigravity's `fileView`.
- **Local URL Detection & Dynamic Config Switcher** — Auto-extracts `localhost` / `127.0.0.1` URLs from output or listening ports with 1-click Open and Copy; top-right config switcher opens any active `.vscode`, JetBrains, or discovered manifest file directly.
- **Clean Process-Tree & Connection Governance** — Unix `PGID` process-group teardown prevents orphaned ports; visibility-aware SSE capping (`MAX_SSE_CLIENTS = 4`) keeps Chromium's HTTP/1.1 connection pool healthy.

---

## Maintenance & Lifecycle

| Action | Command |
| :--- | :--- |
| **Health diagnostics** | `npx -y agy-run doctor` *(offline: `node ~/.gemini/config/plugins/agy-run/scripts/install.mjs doctor`)* |
| **Check for updates (read-only)** | `node ~/.gemini/config/plugins/agy-run/scripts/install.mjs update --check` |
| **Update to latest** | `npx -y agy-run@latest install` *(or `... update`)* |
| **Check install & Sidecar status** | `npx -y agy-run status` |
| **Clean uninstall** | `npx -y agy-run uninstall` |

> In a local clone, `./install.sh <subcommand>` (macOS/Linux) and `.\install.ps1 <subcommand>` (Windows) forward all subcommands above.

---

## Compatibility

| Environment | Sidecar Panel | Managed Tasks & Logs | External Process Discovery |
| :--- | :---: | :---: | :---: |
| **Antigravity Desktop / IDE (macOS)** | Full | Full (`PGID` cleanup) | Full (`ps` + `lsof`) |
| **Antigravity Desktop / IDE (Linux)** | Full | Full (`PGID` cleanup) | Full (`ps` + `/proc` + `lsof`) |
| **Antigravity Desktop / IDE (Windows)** | Full | Full (`taskkill /T /F`) | Degrades gracefully (managed tasks only) |
| **Antigravity CLI (`agy`)** | N/A (no aux pane) | Hook fail-open (`{}`) | N/A |

---

## Architecture & Security

| Component | Path | Role |
| :--- | :--- | :--- |
| **Plugin Manifest** | [`plugin.json`](plugin.json) | Antigravity plugin metadata passing `agy plugin validate --strict` |
| **UI Sidecar** | [`sidecars/runner/`](sidecars/runner/) | Loopback `127.0.0.1` HTTP + SSE server and zero-build vanilla UI |
| **Core Engine** | [`lib/`](lib/) | JSONC & TOML parsers, multi-ecosystem discovery, VS Code & JetBrains compilers, PGID process manager, external process discovery |
| **Lifecycle Hook** | [`hooks.json`](hooks.json) → [`scripts/session-start.mjs`](scripts/session-start.mjs) | `<50ms` fail-open `SessionStart` + turn-start `PreInvocation` (`invocationNum === 0`) incremental status injection (`{}` when idle or unchanged) |
| **Lifecycle CLI** | [`scripts/install.mjs`](scripts/install.mjs) | Cross-platform install, symlink dev mode, update, `doctor`, safe uninstall |

`agy-run` runs 100% locally with constant-time `X-Sidecar-Token` verification, zero-`innerHTML` UI rendering, `0600` runtime/log files, workspace symlink escape checks, safe non-shell `argv` dispatch for structured IDE configs, and multi-factor verification (`lstart` + `cwd` + command + ancestor protection) before terminating external processes. See [SECURITY.md](SECURITY.md) for details.

## Development

```bash
npm test          # Run unit, linkage, discovery, JetBrains, UI view-model, and installer tests
npm run validate  # Run `agy plugin validate --strict .`
npm run doctor    # Run local installation & runtime health checks
```

Open [`examples/polyglot/`](examples/polyglot/README.md) as a workspace to preview all 15 supported config kinds together in the side panel. Contributions are welcome — see [CONTRIBUTING.md](CONTRIBUTING.md).

## License

[MIT](LICENSE) © 2026 pzpupu
