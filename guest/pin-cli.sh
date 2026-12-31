#!/bin/bash
# 保证 Cursor CLI 与 Grok 同时可用：agent/cursor-agent 指向 Cursor，grok 指向 Grok。
set -euo pipefail
home="${HOME:-/home/cage}"
bin="$home/.local/bin"
mkdir -p "$bin" "$home/.grok/bin" "$home/.grok/downloads"

cursor=""
if [ -d "$home/.local/share/cursor-agent/versions" ]; then
  latest=$(ls -1 "$home/.local/share/cursor-agent/versions" 2>/dev/null | sort | tail -n 1 || true)
  if [ -n "$latest" ] && [ -x "$home/.local/share/cursor-agent/versions/$latest/cursor-agent" ]; then
    cursor="$home/.local/share/cursor-agent/versions/$latest/cursor-agent"
  fi
fi
if [ -n "$cursor" ]; then
  ln -sfn "$cursor" "$bin/agent"
  ln -sfn "$cursor" "$bin/cursor-agent"
fi

grok=""
if [ -x "$home/.grok/bin/agent-host" ]; then
  grok="$home/.grok/bin/agent-host"
elif [ -x "$home/.grok/bin/grok" ]; then
  grok="$home/.grok/bin/grok"
else
  latest=$(ls -1 "$home/.grok/downloads"/agent-host-* 2>/dev/null | sort | tail -n 1 || true)
  if [ -n "$latest" ] && [ -x "$latest" ]; then
    grok="$latest"
    ln -sfn "$grok" "$home/.grok/bin/agent-host"
    ln -sfn agent-host "$home/.grok/bin/grok"
    grok="$home/.grok/bin/grok"
  fi
fi
if [ -n "$grok" ]; then
  ln -sfn "$grok" "$bin/grok"
fi
