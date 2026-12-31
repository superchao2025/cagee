#!/bin/bash
# 联网阶段：此时网关只放行软件源域名。参数为要安装的组件。
set -euo pipefail
export DEBIAN_FRONTEND=noninteractive

install_base() {
  apt-get update
  apt-get install -y --no-install-recommends \
    chromium chromium-l10n tigervnc-standalone-server openbox \
    fonts-noto-cjk fonts-noto-color-emoji dbus-x11 \
    git curl ca-certificates jq ripgrep less unzip xz-utils locales tzdata openssh-client bubblewrap
  systemctl restart cage-vnc.service
}

as_user() {
  sudo -u cage -H bash -lc "$1"
}

install_grok() {
  as_user 'set -euo pipefail
    mkdir -p "$HOME/.grok/downloads" "$HOME/.grok/bin" "$HOME/.local/bin"
    if [ -x "$HOME/.grok/bin/agent-host" ] || [ -x "$HOME/.local/bin/grok" ]; then
      exit 0
    fi
    if curl -fsSL --connect-timeout 8 --max-time 60 https://x.ai/cli/unified/install.sh | bash; then
      exit 0
    fi
    ver=$(curl -fsS --max-time 20 https://storage.googleapis.com/grok-build-public-artifacts/cli/unified/latest | tr -d "[:space:]")
    obj="agent-host-${ver}-linux-aarch64"
    base="https://storage.googleapis.com/grok-build-public-artifacts/cli/unified"
    work=$(mktemp -d)
    curl -fsSL --retry 2 -o "$work/$obj.sha256" "$base/$obj.sha256"
    want=$(cut -d" " -f1 < "$work/$obj.sha256" | tr -d "[:space:]")
    curl -fL --retry 2 -o "$work/$obj" "$base/$obj"
    got=$(sha256sum "$work/$obj" | cut -d" " -f1)
    [ "$want" = "$got" ]
    install -m 0755 "$work/$obj" "$HOME/.grok/downloads/$obj"
    ln -sfn "../downloads/$obj" "$HOME/.grok/bin/agent-host"
    ln -sfn agent-host "$HOME/.grok/bin/grok"
    rm -rf "$work"
  '
}

pin_cli() {
  as_user "bash /usr/local/lib/cage/pin-cli.sh"
}

apt_install() {
  apt-get update
  apt-get install -y --no-install-recommends "$@"
}

for component in "$@"; do
  case "$component" in
    base) install_base ;;
    claude) as_user 'set -o pipefail; curl -fsSL https://claude.ai/install.sh | bash' ;;
    cursor)
      as_user 'set -o pipefail; curl -fsS https://cursor.com/install | bash'
      install_grok || echo "Grok CLI 安装失败，Cursor CLI 仍可使用" >&2
      pin_cli
      ;;
    grok)
      install_grok
      pin_cli
      ;;
    codex) as_user 'set -o pipefail; curl -fsSL https://chatgpt.com/codex/install.sh | CODEX_NON_INTERACTIVE=1 sh' ;;
    adb) apt_install adb ;;
    docker) apt_install docker-cli docker-compose ;;
    # 本地命令型 MCP 服务常用 npx 和 uvx 启动。
    mcp)
      apt_install nodejs npm pipx
      as_user 'pipx install uv'
      ;;
    *) echo "未知组件 $component" >&2; exit 2 ;;
  esac
  touch "/var/lib/cage/installed-$component"
done
