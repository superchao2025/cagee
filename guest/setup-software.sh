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

# 虚拟机内的 Docker 引擎。/run/docker.sock 留给本机通道，安装前先写好单元文件，避免默认套接字占掉它。
install_dockerd() {
  ln -sfn /dev/null /etc/systemd/system/docker.socket
  cat >/etc/systemd/system/docker.service <<'EOF'
[Unit]
Description=Cage Docker Engine
Wants=containerd.service
After=network.target containerd.service
[Service]
Type=notify
ExecStart=dockerd -G cage -H unix:///run/docker-vm.sock --containerd=/run/containerd/containerd.sock
Restart=always
RestartSec=2
Delegate=yes
KillMode=process
LimitNOFILE=1048576
TasksMax=infinity
OOMScoreAdjust=-500
[Install]
WantedBy=multi-user.target
EOF
  systemctl daemon-reload
  apt_install docker.io docker-cli docker-compose docker-buildx
  systemctl enable --now docker.service
}

older_than() {
  [ "$(printf '%s\n%s\n' "$2" "$1" | sort -V | head -n1)" != "$2" ]
}

# 对话页的 ACP 适配器，版本由锁文件固定；只装纯 JS 部分，claude 和 codex 用虚拟机里已装的程序。
install_acp() {
  local lib=/usr/local/lib/cage
  local adapters=$lib/acp/node_modules/@agentclientprotocol
  rm -f "$lib/acp/installed.lock"
  install -d -m 755 "$lib/acp"
  install -m 644 "$lib/acp-package.json" "$lib/acp/package.json"
  install -m 644 "$lib/acp-package-lock.json" "$lib/acp/package-lock.json"
  (cd "$lib/acp" && "$lib/node" "$lib/lib/node_modules/npm/bin/npm-cli.js" ci \
    --omit=optional --ignore-scripts --no-audit --no-fund \
    --registry https://registry.npmjs.org/ --cache /tmp/cage-npm)
  rm -rf /tmp/cage-npm
  chmod -R a+rX "$lib/acp"

  # 适配器要求的最低版本比已装的新时先升级命令行。
  local need have
  need=$("$lib/node" -p "require('$adapters/claude-agent-acp/package.json').minimumClaudeCodeVersion")
  have=$(as_user 'claude --version 2>/dev/null || true' | grep -oE '[0-9]+\.[0-9]+\.[0-9]+' | head -n1 || true)
  if [ -n "$have" ] && older_than "$have" "$need"; then
    as_user 'set -o pipefail; curl -fsSL https://claude.ai/install.sh | bash'
  fi
  need=$("$lib/node" -p "require('$adapters/codex-acp/package.json').dependencies['@openai/codex'].replace(/^[^0-9]*/, '')")
  have=$(as_user 'codex --version 2>/dev/null || true' | grep -oE '[0-9]+\.[0-9]+\.[0-9]+' | head -n1 || true)
  if [ -n "$have" ] && older_than "$have" "$need"; then
    as_user 'set -o pipefail; curl -fsSL https://chatgpt.com/codex/install.sh | CODEX_NON_INTERACTIVE=1 sh'
  fi
  install -m 644 "$lib/acp-package-lock.json" "$lib/acp/installed.lock"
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
    acp) install_acp ;;
    adb) apt_install adb ;;
    docker) apt_install docker-cli docker-compose ;;
    dockerd) install_dockerd ;;
    # 本地命令型 MCP 服务常用 npx 和 uvx 启动。
    mcp)
      apt_install nodejs npm pipx
      as_user 'pipx install uv'
      ;;
    kubectl)
      ver=$(curl -fsSL --connect-timeout 8 --max-time 20 https://dl.k8s.io/release/stable.txt | tr -d '[:space:]')
      curl -fsSL --retry 2 -o /tmp/kubectl "https://dl.k8s.io/release/${ver}/bin/linux/arm64/kubectl"
      curl -fsSL --retry 2 -o /tmp/kubectl.sha256 "https://dl.k8s.io/release/${ver}/bin/linux/arm64/kubectl.sha256"
      echo "$(cat /tmp/kubectl.sha256)  /tmp/kubectl" | sha256sum -c
      install -m 755 /tmp/kubectl /usr/local/bin/kubectl
      rm -f /tmp/kubectl /tmp/kubectl.sha256
      ;;
    *) echo "未知组件 $component" >&2; exit 2 ;;
  esac
  touch "/var/lib/cage/installed-$component"
done
