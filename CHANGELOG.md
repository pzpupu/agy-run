# Changelog

All notable changes to `agy-run` are documented in this file.
The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/).

## [0.7.1] - 2026-12-14

### Added

- **Turn-start `PreInvocation` incremental awareness hook (`hooks.json`, `scripts/session-start.mjs`)**:
  - Added a flat `PreInvocation` handler alongside `SessionStart` in `hooks.json` (reusing the single hook script with zero new runtime files or dependencies) so the Agent detects services started or commands failing mid-session even when the side panel is hidden or collapsed, while preserving the composer status capsule dual-channel fallback.
  - Strictly gated `PreInvocation` to turn starts (`invocationNum === 0`, compatible with proto3 omitted zero values) so mid-turn tool continuation calls return `{}` immediately with zero disk or HTTP I/O.
  - Added per-conversation SHA-256 fingerprint deduplication stored atomically (`0600`) at `artifactDirectoryPath/scratch/.agy-run-hook-state.json` (digests only): prevents duplicate injection right after `SessionStart`, returns `{}` (`0 tokens`) when idle or unchanged, creates no file on idle workspaces, and auto-removes the state file once tasks return to idle.
  - Added unit and end-to-end linkage tests (`test/linkage.test.mjs`) covering `isTurnStartInvocation`, mid-session start/failure delta sync, cross-conversation isolation, idle cleanup, and direct `hooks.json` shell execution, and updated bilingual docs (`README.md`, `README.zh-CN.md`, `CONTRIBUTING.md`, `SECURITY.md`).

## [0.7.0] - 2026-12-14

### Added

- **Dual topbar classification modes (`sidecars/runner/ui/`)**:
  - Added a persistent **By Config Source** (`source`) topbar classification mode alongside the original **By Task Type** (`kind`: Stacks / Services / Tasks / Other) mode, switchable via a top-right toggle button (`#filterModeBtn`, persisted in `localStorage` under `agy-run:filter-mode`) with bilingual tooltips, toast confirmation, and 2D FLIP group transitions.
  - Merged `.vscode/tasks.json` and `.vscode/launch.json` under a single `VS Code` topbar pill while splitting `tasks.json` and `launch.json` into clear subcategories in the task list below; kept topbar single-row across narrow and wide panels with mouse-wheel horizontal scrolling and dynamic `mask-image` edge fades.
  - Added graceful single-category fallback so switching into a single-source or single-kind view preserves clear mode feedback without collapsing the topbar.
- **Official colored brand logos on task cards (`sidecars/runner/ui/app.js`, `styles.css`)**:
  - Added zero-dependency inline multi-color vector brand logos for all 17 config/process sources (`VS Code` tasks & launch, `JetBrains`, `Node.js`, `Python`, `Rust`, `Go`, `Docker`, `Flutter`, `Maven`, `Gradle`, `Deno`, `PHP`, `Makefile`, `justfile`, `Taskfile`, and external terminal processes).
  - Rendered as crisp right-aligned `18px` (`16px` in compact split sidebar) brand badges with source hover tooltips on idle cards, yielding smoothly to opaque Restart/Stop buttons when running.
- **Runnable IDE configs & 15-ecosystem showcase workspace (`.vscode/launch.json`, `.run/`, `examples/polyglot/`)**:
  - Added real runnable VS Code launch and JetBrains run configs at the repository root plus a self-contained `examples/polyglot/` showcase workspace covering all 15 supported config kinds (excluded from published runtime packages).

### Changed

- **Unified `JetBrains` naming across UI & docs**: Renamed user-facing `IDEA` labels to `JetBrains` across the topbar pills, group headings, empty-state guidance, and AI context summaries to accurately cover all JetBrains IDEs (IntelliJ IDEA, WebStorm, PyCharm, GoLand, RustRover, Android Studio, etc.) while keeping internal `source: 'idea'` protocol compatibility.
- **Refreshed bilingual docs & visual assets (`README.md`, `README.zh-CN.md`, `assets/`)**: Updated Light/Dark static previews and `assets/demo.gif` to showcase dual category switching, official colored brand icons, live split ANSI logs, and Dark mode.

## [0.6.0] - 2026-12-14

### Added

- **Multi-ecosystem zero-config command auto-discovery (`lib/project-discovery.mjs`, `lib/toml.mjs`, `lib/shell-utils.mjs`)**:
  - Expanded zero-config auto-discovery beyond `package.json` to statically parse workspace-root project manifests without executing external CLIs: `Makefile` / `makefile` / `GNUmakefile`, `justfile` / `Justfile` / `.justfile`, `Taskfile.yml` / `Taskfile.yaml`, `pyproject.toml`, `Cargo.toml`, `go.mod`, `pom.xml`, `build.gradle` / `build.gradle.kts`, `deno.json` / `deno.jsonc`, `composer.json`, `pubspec.yaml` (Flutter & Dart), and `compose.yml` / `docker-compose.yml`.
  - Added a zero-dependency TOML v1.0 parser (`lib/toml.mjs`) with prototype-pollution and nesting-depth protection, automatic Python toolchain detection (`uv` / `poetry` / `pdm` / `pixi` / `rye` / `hatch` / `pipenv` / `.venv`), Cargo multi-`[[bin]]` & workspace discovery (with path deduplication and workspace boundary checks), and automatic cross-source label disambiguation when multiple manifests share task names.
- **JetBrains / IntelliJ IDEA run configurations support (`lib/idea-config.mjs`)**:
  - Reads `.run/*.run.xml`, `.idea/runConfigurations/*.xml`, and `.idea/workspace.xml` (`RunManager`, skipping `default` templates and `temporary` runs) via a zero-dependency linear-time XML parser with depth limits and error isolation.
  - Supports Spring Boot, Java Application (Maven `exec:java` & scope-verified Gradle `run`), Maven, Gradle, Shell Script, npm, Node.js, Go, Python / Django / Flask / FastAPI, Cargo, Makefile, Docker Compose, Flutter (with Windows `flutter.bat` shell fallback), Dart, and `CompoundRunConfigurationType` stacks, passing structured arguments safely via `mode: 'process'` / `ParametersListUtil`-compatible splitting to prevent shell expansion and preserve Windows UNC paths.
- **Unified hot-reloading, literal external matching & dynamic config menu (`lib/process-manager.mjs`, `lib/external-process.mjs`, `sidecars/runner/ui/`)**:
  - Unified workspace-root manifest watchers and IDE subdir watchers (`.vscode/`, `.run/`, `.idea/`, `.idea/runConfigurations/`), extended `files` snapshot metadata with `ideaConfigs` and `discovered` (preserving `tasksJson` / `launchJson` / `packageJson`), disabled glob expansion on all auto-discovered commands, and upgraded the side-panel config popover to render all detected config files dynamically with zero `innerHTML`.
- **Redesigned bilingual documentation, refreshed demo GIF & bilingual Issue forms (`README.md`, `README.zh-CN.md`, `assets/demo.gif`, `.github/ISSUE_TEMPLATE/`)**:
  - Reorganized English and Simplified Chinese READMEs to foreground minimalist zero-intrusion design (`0` MCP/Rules/Skills/deps/idle tokens) and automatic Agent awareness, added an ecosystem/IDE support request entry, refreshed `assets/demo.gif` to showcase multi-ecosystem + JetBrains IDEA discovery with dynamic config switcher and Light/Dark modes, and unified all GitHub Issue templates into single-file EN/zh-CN bilingual forms.

## [0.5.0] - 2026-12-14

### Added

- **Zero-config `package.json` `scripts` auto-discovery (`lib/vscode-config.mjs`, `lib/process-manager.mjs`, `sidecars/runner/ui/`)**:
  - Automatically discovers runnable `scripts` from workspace-root `package.json` whenever `.vscode/tasks.json` is absent or defines no tasks (coexisting cleanly with `.vscode/launch.json`), turning any Node/JS/TS repository into clickable cards immediately upon install.
  - Detects the workspace package manager (`packageManager` field > `pnpm-lock.yaml` / `bun.lock` / `bun.lockb` / `yarn.lock` / `package-lock.json` > `npm`), classifies long-running dev/watch scripts into **Services** (`isBackground: true`) and one-shot scripts into **Tasks**, skips npm internal lifecycle hooks and paired `pre*`/`post*` hooks without falsely excluding names like `preview` or `prettier`, and displays the underlying script command in monospace subtitles.
  - Added dual non-recursive directory watchers (workspace root + `.vscode/` with automatic inode rebind on directory replacement) so edits to `package.json`, lockfiles, or newly created `.vscode/tasks.json` hot-reload live.
  - Added `package.json` entry to the top-right config file switcher (`#openPackageItem`), status capsule URI fallback, and `package.json script` AI context summary wording.

### Fixed

- **Retired active task preservation & literal script matching (`lib/process-manager.mjs`, `lib/external-process.mjs`)**:
  - Preserves actively running tasks removed during a config switch (e.g. `package.json` → `.vscode/tasks.json`) as stoppable retired items until they stop/exit, rejecting invalid restarts upfront instead of leaving hidden port-holding processes.
  - Disabled shell glob expansion when matching external processes against literal `package.json` script names, and preserved verbatim script keys in `resolveItem` exact-ID lookup.

## [0.4.0] - 2026-12-14

### Added

- **Antigravity-native dual-column split layout (`sidecars/runner/ui/`)**:
  - Enabled side-by-side split layout by default when panel width `>= 540px` (wide left live log console ~66% + compact right task sidebar ~34%, separated by a draggable vertical divider), matching Antigravity Desktop's native panel proportions; automatically falls back to stacked layout on narrower panels.
  - Added a top-right layout toggle button (`#layoutToggleBtn`) to switch between **Split** and **Stacked** layouts at any time, persisting layout preference, sidebar width, and drawer height in `localStorage`.
  - Keeps the log console hidden when launching into an idle workspace with no running tasks so the task list occupies 100% width; clicking any idle task opens a centered log placeholder with command preview and an in-place **Start / Run again** button (hiding empty Copy/Clear actions).
- **Container-query adaptive multi-column task grid (`sidecars/runner/ui/styles.css`, `app.js`)**:
  - Automatically flows task cards into `1 / 2 / 3 / 4` columns based on the task list container width (`< 560px` / `560–959px` / `960–1319px` / `>= 1320px`) while pairing adjacent single-item sections on wide panels and upgrading FLIP reorder transitions to 2D `translate(dx, dy)`.
- **Custom viewport-aware hover tooltips (`sidecars/runner/ui/`)**:
  - Added a zero-dependency floating `#tooltip` layer covering 100% of UI buttons and controls with automatic viewport edge clamping, top/bottom flipping, fast adjacent-button warm handoff, immediate hide on click/scroll/popover, and `aria-disabled` tooltip support for non-runnable tasks.

### Changed & Fixed

- **Tactile card & icon polish**: Restructured `.task-card` into vertically centered `.card-main` + full-width aligned `.url-row`, introduced distinct `--ar-tile-*` / `--ar-chip-*` surface tokens for clear Light/Dark visual hierarchy, redrew the play icon as a smooth rounded path and the `AI` button sparkle as an optically centered 4-point star, moved group counts next to section titles (`Stacks (1)` / `组合栈 (1)`), and fixed long member-chip / URL ellipsis truncation.
- **Narrow console-bar overlap fix**: Made `.drawer` a container-query root with strict `.console-title` overflow containment, higher shrink priority for `.console-meta` and `.member-select`, and staged narrow-width adaptations (`<= 430px` / `360px` / `300px`) so task names and right-side controls never overlap.

## [0.3.2] - 2026-12-14

### Fixed

- Normalized `package.json` `bin["agy-run"]` (`scripts/install.mjs`) and `repository.url` (`git+https://...`) per `npm pkg fix` for warning-free OIDC publishing and Trusted Publisher validation.

## [0.3.1] - 2026-12-13

### Fixed

- **Antigravity `SafeContentFrame` / `plugin:` Sidecar blank-screen fix (`lib/server.mjs`, `sidecars/runner/ui/`)**:
  - Removed the conflicting HTTP `Content-Security-Policy` header (`script-src 'self'; base-uri 'self'`) that blocked Antigravity's host-injected `<base>` and inline bootstrap globals, keeping `<meta http-equiv="Content-Security-Policy" content="frame-src 'none'; child-src 'none'" />` aligned with Antigravity's built-in sidecars.
  - Switched frontend assets to zero-build classic root-relative scripts (`/styles.css`, `/i18n.js`, `/view-model.js`, `/app.js`) to eliminate ES-module CORS blocking inside `blob:` / `plugin:` frames, and added `window.__ANTIGRAVITY_SIDECAR_SEARCH__` bootstrap support.

### Added

- **npm / `npx` cross-platform distribution (`package.json`, `scripts/install.mjs`, `.github/workflows/release.yml`, `README*.md`)**:
  - Exposed the `agy-run` CLI binary (`npx -y agy-run install`, `doctor`, `status`, `update`, `uninstall`) with strict `files` whitelisting and ephemeral `node_modules` `--link` protection.
  - Added opt-in zero-token npm OIDC Trusted Publishing (`publish-npm` job gated by `vars.NPM_TRUSTED_PUBLISHING == 'true'`) and upgraded CI/Release workflows to `actions/checkout@v5` and `actions/setup-node@v5` (Node 24).

## [0.3.0] - 2026-12-13

### Added

- **Open-source distribution & lifecycle CLI (`scripts/install.mjs`, `install.sh`, `install.ps1`)**:
  - Added cross-platform one-line installers (`install.sh` for macOS/Linux, `install.ps1` for Windows PowerShell) and a zero-dependency lifecycle CLI supporting `install` (`--link`, `--project`, `--target`, `--force`), manual `update` (`--check`, staged validation before swap), `status`, `doctor` (`--json`), and safe identity-verified `uninstall`.
  - Added self-deletion and symlink protection (also applied to backward-compatible `scripts/sync-plugin.mjs`).
- **Bilingual UI & documentation (`sidecars/runner/ui/i18n.mjs`, `README.md`, `README.zh-CN.md`)**:
  - Added automatic `en` / `zh-CN` UI localization (with `?lang=en|zh-CN` query override) and full English + Simplified Chinese documentation with real Light/Dark screenshots.
- **Repository standards & CI/Release automation**:
  - Added `LICENSE` (MIT), `SECURITY.md`, `CONTRIBUTING.md`, `CHANGELOG.md`, `.gitattributes`, GitHub issue/PR templates, cross-OS GitHub Actions CI (`.github/workflows/ci.yml`), and tagged release workflow with `SHA256SUMS.txt` (`.github/workflows/release.yml`).
- **Modular zero-build frontend & unit tests (`sidecars/runner/ui/`, `test/ui-view-model.test.mjs`, `test/install.test.mjs`)**:
  - Split the monolithic `index.html` into static ES modules (`index.html`, `styles.css`, `i18n.mjs`, `view-model.mjs`, `app.mjs`) with zero build step, enabling strict `script-src 'self'` CSP and direct Node unit testing of sorting, status summary, and capsule view logic.

### Security & Compatibility

- Hardened `/api/resolve-file` with `realpathSync` validation to block workspace symlink escapes.
- Added `Content-Security-Policy` (`script-src 'self'`), `X-Content-Type-Options: nosniff`, and `Referrer-Policy: no-referrer` response headers.
- Enforced fail-closed ephemeral token generation in `sidecars/runner/main.mjs` when `ANTIGRAVITY_SIDECAR_UI_TOKEN` is absent.
- Hardened `hooks.json` with resilient `PLUGIN_ROOT`/`GEMINI_HOME` path discovery and updated `lib/runtime-bridge.mjs` to support custom `GEMINI_HOME` and non-default plugin install directory names.
- Extended `scripts/session-start.mjs` to support multi-root workspaces (up to 4 roots) and fixed symlink `realpathSync` detection for direct script execution.
- Made `quoteShellArg()` in `lib/vscode-config.mjs` platform-aware for Windows `cmd.exe`, and added Windows signal and test compatibility.

## [0.2.0] - 2026-12-13

### Added

- **Low-intrusion Sidecar + Hook architecture**: Removed MCP server, global Rules, and Skills in favor of a zero-noise `SessionStart` hook, `0600` ANSI-stripped plain-text log mirroring, and automatic composer status capsule sync.
- **External process awareness & unmanaged workspace adoption**: Automatically detects matching external task processes and unmanaged workspace listening/dev-watcher processes on macOS/Linux, supports safe per-item stop, restart-to-attach logs, and lossless comment-preserving save into `.vscode/tasks.json`.
- **Active task priority sorting with FLIP animations**: Floats running/starting tasks to a top active section with smooth vertical FLIP transitions and anti-flicker protection during restarts.
- **Refreshed tactile UI & icon**: Rebuilt high-contrast Light/Dark side-panel UI (`--ar-*` CSS variable isolation), single 38px console log drawer with ANSI colors & clickable source jumps, unified `.vscode` config menu, one-click URL open + copy with check feedback, compact `agy-run(n)` / `快捷命令(n)` tab pill title, and dual-layer SSE connection pool governance (`MAX_SSE_CLIENTS = 4`).

## [0.1.0] - 2026-12-13

### Added

- Initial Antigravity UI Sidecar plugin supporting `.vscode/tasks.json` and `.vscode/launch.json` (JSONC, variable expansion, platform overrides, `dependsOn` deduplication, `problemMatcher.background`, `compounds`, PGID process-tree cleanup, and live SSE streaming).
