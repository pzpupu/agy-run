# Security Policy

## Security Model

`agy-run` runs locally as an Antigravity UI Sidecar and `SessionStart` / `PreInvocation` Hook. Because it spawns workspace commands, inspects local user processes, and can write to `.vscode/tasks.json`, it is designed with strict local-only security boundaries:

1. **Loopback-only HTTP server & constant-time token auth**
   - The Sidecar binds exclusively to `127.0.0.1` (never `0.0.0.0`).
   - All `/api/*`, `/_sidecar/*`, and `/api/events` endpoints require `X-Sidecar-Token` (or `?token=`) checked with `crypto.timingSafeEqual`.
   - When launched without `ANTIGRAVITY_SIDECAR_UI_TOKEN`, `sidecars/runner/main.mjs` fails closed by generating a 24-byte cryptographically random ephemeral token (unless `AGY_RUN_ALLOW_UNAUTHENTICATED=1` is explicitly set for local debugging).
   - Static UI assets are served from an explicit filename allowlist (zero arbitrary file serving).

2. **Browser & XSS hardening**
   - Responses include `X-Content-Type-Options: nosniff` and `Referrer-Policy: no-referrer`, and `index.html` sets `<meta http-equiv="Content-Security-Policy" content="frame-src 'none'; child-src 'none'">` (aligned with Antigravity's built-in sidecars so host `SafeContentFrame`/`plugin:` bootstrap injection works seamlessly).
   - The UI contains zero inline `<script>` blocks, zero `eval`/`Function`, and zero `innerHTML` writes (all DOM updates use `document.createElement` and `textContent`).

3. **Environment & file isolation**
   - `ANTIGRAVITY_SIDECAR_*` and `ANTIGRAVITY_CSRF_TOKEN` are stripped before spawning any workspace child process.
   - `runtime.json`, mirrored plain-text task logs, and per-conversation hook deduplication fingerprints (`scratch/.agy-run-hook-state.json`, storing only SHA-256 digests and auto-removed when idle) are written atomically with mode `0600` (inside `0700` runtime/log directories on POSIX).
   - `/api/resolve-file` checks both lexical path containment and `fs.realpathSync()` so symlinks inside a workspace cannot escape the workspace root.
   - `/api/open-url` strictly allows only `http:` and `https:` URLs.

4. **Safe external process detection & termination (macOS / Linux)**
   - External discovery only inspects processes owned by the current UID and hard-excludes the Sidecar itself, its entire ancestor chain (protecting Antigravity and the host shell), zombie processes, and Sidecar-managed process trees.
   - Stopping an external process re-verifies `lstart`, `cwd`, and exact command tokens (no wildcards) to prevent PID-reuse mis-termination, and sends signals strictly by verified PID list (never blind PGID kills on external processes).
   - Top-bar **Stop All** stops configured tasks only (never unmanaged processes); Sidecar `shutdown()` stops Sidecar-owned child processes only (`includeExternal: false`).

5. **Zero telemetry & zero silent updates**
   - `agy-run` has zero runtime npm dependencies and sends zero telemetry, logs, or source code over the network.
   - Network access occurs **only** when a user explicitly invokes `install.sh`, `install.ps1`, or `node scripts/install.mjs update`.

## Scope Limitations

- `agy-run` intentionally executes commands defined in your workspace's `.vscode/tasks.json` and `.vscode/launch.json`. Only open and launch tasks in repositories you trust.
- External OS process discovery and termination are currently supported on macOS and Linux; Windows degrades gracefully to Sidecar-managed tasks only.

## Reporting a Vulnerability

If you discover a security vulnerability in `agy-run`, please **do not** open a public issue with exploit details. Instead:

1. Use [GitHub Private Vulnerability Reporting](https://github.com/pzpupu/agy-run/security/advisories/new) on this repository, or
2. Contact the maintainer via the repository profile (`https://github.com/pzpupu`) with reproduction steps and impact assessment.

We aim to acknowledge reports within 72 hours and ship a verified fix before public disclosure.
