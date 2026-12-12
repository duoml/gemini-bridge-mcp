#!/usr/bin/env bash
# 一键完成依赖同步与服务端编译：npm install + npm run build
set -euo pipefail

# 无论从哪个目录调用，都切到脚本所在的项目根目录
cd "$(dirname "$0")"

if ! command -v node >/dev/null 2>&1 || ! command -v npm >/dev/null 2>&1; then
  echo "[build.sh] 未找到 node / npm，请先安装 Node.js 20 及以上版本" >&2
  exit 1
fi

# 要求 Node.js 20 及以上
NODE_MAJOR="$(node -p 'process.versions.node.split(".")[0]')"
if [ "$NODE_MAJOR" -lt 20 ]; then
  echo "[build.sh] Node.js 版本过低（当前 $(node -v)），需要 20 及以上" >&2
  exit 1
fi

echo "[build.sh] 同步依赖..."
npm install

echo "[build.sh] 编译服务端..."
npm run build

echo "[build.sh] 完成，产物位于 $(pwd)/dist"
