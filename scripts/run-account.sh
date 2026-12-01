#!/usr/bin/env bash
set -euo pipefail

ACC_NAME="${1:?usage: run-account.sh <account_name>}"
GUARDIAN_DIR="${MUSE_GUARDIAN_DIR:-$HOME/muse-guardian}"
NODE_BIN="${NODE_BIN:-$(command -v node || echo /usr/local/bin/node)}"

export MUSE_DATA_DIR="$GUARDIAN_DIR/accounts/$ACC_NAME/data"
export MUSE_LOG_DIR="$GUARDIAN_DIR/accounts/$ACC_NAME/log"
export MUSE_GUARD_DATA="$MUSE_DATA_DIR"
# Optional: set MUSE_PROXY=http://127.0.0.1:PORT if host IP is rate-limited by Muse.ai

mkdir -p "$MUSE_DATA_DIR" "$MUSE_LOG_DIR"
cd "$GUARDIAN_DIR/repo/MuseAutoApprove"
exec "$NODE_BIN" muse-daemon.cjs --loop 10000 --always --fallback-once
