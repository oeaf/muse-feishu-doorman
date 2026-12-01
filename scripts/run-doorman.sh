#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DOORMAN_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
NODE_BIN="${NODE_BIN:-$(command -v node || echo /usr/local/bin/node)}"

# Keep Feishu WebSocket direct; doorman.mjs applies config.museProxy only to muse.ai requests
unset HTTP_PROXY HTTPS_PROXY ALL_PROXY http_proxy https_proxy all_proxy

cd "$DOORMAN_DIR"
exec "$NODE_BIN" doorman.mjs --config "$DOORMAN_DIR/config.json"
