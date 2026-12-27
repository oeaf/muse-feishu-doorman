#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DOORMAN_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
NODE_BIN="${NODE_BIN:-$(command -v node || echo /usr/local/bin/node)}"

# Keep WeChat iLink direct; wx-doorman passes config.museProxy only to Muse worker processes
unset HTTP_PROXY HTTPS_PROXY ALL_PROXY http_proxy https_proxy all_proxy

cd "$DOORMAN_DIR"
exec "$NODE_BIN" wx-doorman.mjs --config "$DOORMAN_DIR/wx-config.json"
