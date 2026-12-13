#!/usr/bin/env sh
# agy-run cross-platform POSIX installer (macOS / Linux)
# Supports:
#   curl -fsSL https://raw.githubusercontent.com/pzpupu/agy-run/main/install.sh | sh
#   ./install.sh [install|update|status|doctor|uninstall] [options...]
set -eu

REPO_URL="${AGY_RUN_REPO:-https://github.com/pzpupu/agy-run.git}"
REPO_REF="${AGY_RUN_REF:-}"

if ! command -v node >/dev/null 2>&1; then
  echo "[agy-run] Error: Node.js >= 20 is required but 'node' was not found on PATH." >&2
  exit 1
fi

NODE_MAJOR="$(node -p "Number(process.versions.node.split('.')[0])" 2>/dev/null || echo 0)"
if [ "$NODE_MAJOR" -lt 20 ]; then
  echo "[agy-run] Error: Node.js >= 20 is required (found $(node -v 2>/dev/null || echo unknown))." >&2
  exit 1
fi

# Detect local clone execution vs remote curl | sh execution
SCRIPT_DIR=""
if [ -n "${0:-}" ] && [ -f "$0" ]; then
  SCRIPT_DIR="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"
fi

if [ -n "$SCRIPT_DIR" ] && [ -f "$SCRIPT_DIR/scripts/install.mjs" ] && [ -f "$SCRIPT_DIR/plugin.json" ]; then
  if [ "$#" -eq 0 ]; then
    exec node "$SCRIPT_DIR/scripts/install.mjs" install
  else
    exec node "$SCRIPT_DIR/scripts/install.mjs" "$@"
  fi
fi

if ! command -v git >/dev/null 2>&1; then
  echo "[agy-run] Error: 'git' is required for remote installation." >&2
  exit 1
fi

TMP_DIR="$(mktemp -d "${TMPDIR:-/tmp}/agy-run-install.XXXXXX")"
cleanup() {
  rm -rf "$TMP_DIR"
}
trap cleanup EXIT INT TERM

case "$REPO_URL" in
  -*) echo "[agy-run] Error: Invalid AGY_RUN_REPO value." >&2; exit 1 ;;
esac
case "$REPO_REF" in
  -*) echo "[agy-run] Error: Invalid AGY_RUN_REF value." >&2; exit 1 ;;
esac

echo "[agy-run] Cloning $REPO_URL ..."
if [ -n "$REPO_REF" ]; then
  git clone --depth 1 -c core.autocrlf=false -c core.eol=lf --branch "$REPO_REF" -- "$REPO_URL" "$TMP_DIR/repo"
else
  git clone --depth 1 -c core.autocrlf=false -c core.eol=lf -- "$REPO_URL" "$TMP_DIR/repo"
fi

if [ "$#" -eq 0 ]; then
  node "$TMP_DIR/repo/scripts/install.mjs" install
else
  node "$TMP_DIR/repo/scripts/install.mjs" "$@"
fi
