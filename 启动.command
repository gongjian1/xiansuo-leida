#!/bin/bash
# Mac 双击运行。第一次如果提示「无法打开」，右键这个文件 → 打开。
cd "$(dirname "$0")" || exit 1
export PATH="/opt/homebrew/bin:/usr/local/bin:$PATH"
echo ""
echo "  企业商务线索雷达  启动中..."
echo ""
if ! command -v node >/dev/null 2>&1; then
  echo "  没找到 Node.js，请先到 https://nodejs.org 安装 20 或更新的版本，装好后再双击本文件。"
  read -r -n 1 -s -p "  按任意键关闭"
  exit 1
fi
if [ ! -d node_modules ]; then
  echo "  第一次运行，正在安装依赖，大约一两分钟..."
  if ! npm install --no-audit --no-fund; then
    echo ""
    echo "  依赖安装失败，请检查网络后再双击本文件。"
    read -r -n 1 -s -p "  按任意键关闭"
    exit 1
  fi
fi
PORT_IN_ENV=$(grep -E '^PORT=' .env 2>/dev/null | tail -1 | cut -d= -f2 | tr -d '\r" ')
( sleep 2; open "http://localhost:${PORT_IN_ENV:-8787}" ) &
node server/index.mjs
