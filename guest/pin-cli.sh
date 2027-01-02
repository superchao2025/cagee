#!/bin/bash
# 原来的 Cursor CLI 已由 Grok CLI 取代：grok、agent、cursor-agent 都指向 Grok。
set -euo pipefail
home="${HOME:-/home/cage}"
bin="$home/.local/bin"
mkdir -p "$bin" "$home/.grok/bin" "$home/.grok/downloads"

grok=""
if [ -x "$home/.grok/bin/agent-host" ]; then
  grok="$home/.grok/bin/agent-host"
elif [ -x "$home/.grok/bin/grok" ]; then
  grok="$home/.grok/bin/grok"
else
  latest=$(ls -1 "$home/.grok/downloads"/agent-host-* 2>/dev/null | sort -V | tail -n 1 || true)
  if [ -n "$latest" ] && [ -x "$latest" ]; then
    grok="$latest"
    ln -sfn "$grok" "$home/.grok/bin/agent-host"
    ln -sfn agent-host "$home/.grok/bin/grok"
    grok="$home/.grok/bin/grok"
  fi
fi
if [ -n "$grok" ]; then
  for name in grok agent cursor-agent; do
    ln -sfn "$grok" "$bin/$name"
  done
fi
