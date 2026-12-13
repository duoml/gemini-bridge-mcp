#!/usr/bin/env bash
# 本地 Hub 启动/管理脚本：支持 start（默认，冷启动）| restart | stop | status
set -euo pipefail

cd "$(dirname "$0")"

if ! command -v node >/dev/null 2>&1; then
  echo "[start-hub.sh] 未找到 node，请先安装 Node.js 20 及以上版本" >&2
  exit 1
fi

exec node scripts/hub.mjs "$@"
