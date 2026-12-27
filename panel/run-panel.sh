#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
export PATH="/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:${PATH:-}"
export MUSE_GUARDIAN_DIR="${MUSE_GUARDIAN_DIR:-$HOME/muse-guardian}"
export DOORMAN_DIR="${DOORMAN_DIR:-$MUSE_GUARDIAN_DIR/doorman}"
export LAUNCHD_LABEL_PREFIX="${LAUNCHD_LABEL_PREFIX:-com.muse.doorman.}"
export PANEL_HOST="${PANEL_HOST:-127.0.0.1}"
export PANEL_PORT="${PANEL_PORT:-8336}"

NODE_BIN="${NODE_BIN:-$(command -v node || echo /usr/local/bin/node)}"
mkdir -p "$SCRIPT_DIR/logs"
exec "$NODE_BIN" "$SCRIPT_DIR/panel.mjs"
