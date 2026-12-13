# Changelog

All notable changes to `agy-run` are documented in this file.
The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/).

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
