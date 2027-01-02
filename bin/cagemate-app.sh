#!/bin/sh
# 打包版的 cagemate 命令：用应用自带的运行时执行 CLI，不依赖系统 Node。
here="$(dirname "$(readlink -f "$0")")"
ELECTRON_RUN_AS_NODE=1 exec "$here/../MacOS/Cagemate" "$here/app.asar/dist/cli/index.js" "$@"
