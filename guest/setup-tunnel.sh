#!/bin/bash
# 离线阶段：安装隧道服务和辅助脚本，不需要任何网络。
set -euo pipefail
src="$1"
swap_gb="${2:-16}"
lib=/usr/local/lib/cage

install -d -m 755 "$lib" /var/lib/cage
for f in "$src"/*.js "$src/cage-bridge.py" "$src/hev.yml" "$src/acp-package.json" "$src/acp-package-lock.json"; do
  install -m 644 "$f" "$lib/"
done
for f in tun-up.sh setup-software.sh setup-disk.sh setup-swap.sh pin-cli.sh; do
  install -m 755 "$src/$f" "$lib/$f"
done
bash "$lib/setup-disk.sh"
# 以前只装过 Cursor CLI 的虚拟机，联网后补装 Grok CLI。
if [ -e /var/lib/cage/installed-cursor ]; then
  sudo -u cage -H bash "$lib/pin-cli.sh" || true
  [ -x /home/cage/.local/bin/grok ] || rm -f /var/lib/cage/installed-cursor
fi
install -m 755 "$src/hev-socks5-tunnel" "$lib/hev-socks5-tunnel"
install -m 755 "$src/cage-open" /usr/local/bin/cage-open
install -m 755 "$src/cage-keep-tab" /usr/local/bin/cage-keep-tab
# 开启 iOS 通道后才链接为 /usr/local/bin/xcrun。
install -m 755 "$src/xcrun-shim" "$lib/xcrun-shim"
# 开启本机构建后才链接到 /usr/local/bin。
install -m 755 "$src/mac-shim" "$lib/mac-shim"
# 安装 MCP 服务的命令经同一条通道交给宿主，不受本机构建开关影响。
# 改名前装的命令留在磁盘上已无法使用。
rm -f /usr/local/bin/cage-mcp /usr/local/bin/cage-config
install -m 755 "$src/mac-shim" /usr/local/bin/cagemate-mcp
# 查看和修改 Cagemate 配置，修改前在本机弹框确认。
install -m 755 "$src/mac-shim" /usr/local/bin/cagemate-config
bash "$lib/setup-swap.sh" "$swap_gb"
ln -sf /usr/local/bin/cage-open /usr/local/bin/xdg-open
install -d -m 755 /etc/chromium/policies/managed
install -m 644 "$src/chromium-blank.json" /etc/chromium/policies/managed/cagee-blank.json

systemctl disable --now systemd-resolved.service >/dev/null 2>&1 || true
systemctl mask systemd-resolved.service systemd-networkd-wait-online.service >/dev/null 2>&1 || true

cat >/etc/systemd/system/cage-bridge.service <<'EOF'
[Unit]
Description=Cage vsock bridge
[Service]
ExecStart=/usr/bin/python3 /usr/local/lib/cage/cage-bridge.py
Restart=always
RestartSec=1
[Install]
WantedBy=multi-user.target
EOF

cat >/etc/systemd/system/cage-tunnel.service <<'EOF'
[Unit]
Description=Cage tunnel
After=cage-bridge.service
Requires=cage-bridge.service
[Service]
ExecStart=/usr/local/lib/cage/hev-socks5-tunnel /usr/local/lib/cage/hev.yml
Restart=always
RestartSec=1
LimitNOFILE=65536
[Install]
WantedBy=multi-user.target
EOF

cat >/etc/systemd/system/cage-vnc.service <<'EOF'
[Unit]
Description=Cage browser display
ConditionPathExists=/usr/bin/Xtigervnc
[Service]
User=cage
Environment=HOME=/home/cage
EnvironmentFile=-/etc/default/locale
ExecStart=/bin/sh -c 'Xtigervnc :1 -localhost=1 -rfbport 5901 -SecurityTypes None -geometry 1280x800 -depth 24 & x=$!; sleep 1; DISPLAY=:1 openbox & wait $x'
Restart=always
RestartSec=2
[Install]
WantedBy=multi-user.target
EOF

# Codex 系统层配置：凭据落在各账号自己的 CODEX_HOME，hook 由托管策略下发，无需用户再确认信任。
install -d -m 755 /etc/codex
cat >/etc/codex/config.toml <<'EOF'
cli_auth_credentials_store = "file"
mcp_oauth_credentials_store = "file"
check_for_update_on_startup = false

[tui]
terminal_title = ["activity", "thread-title", "project-name"]
EOF
cat >/etc/codex/requirements.toml <<'EOF'
[features]
hooks = true

[[hooks.SessionStart]]
[[hooks.SessionStart.hooks]]
type = "command"
command = "/usr/local/lib/cage/node /usr/local/lib/cage/hook.js"

[[hooks.UserPromptSubmit]]
[[hooks.UserPromptSubmit.hooks]]
type = "command"
command = "/usr/local/lib/cage/node /usr/local/lib/cage/hook.js"

[[hooks.Stop]]
[[hooks.Stop.hooks]]
type = "command"
command = "/usr/local/lib/cage/node /usr/local/lib/cage/hook.js"
EOF
chmod 644 /etc/codex/config.toml /etc/codex/requirements.toml

systemctl daemon-reload
systemctl enable cage-bridge.service cage-tunnel.service cage-vnc.service >/dev/null 2>&1
systemctl restart cage-bridge.service cage-tunnel.service
[ -x /usr/bin/Xtigervnc ] && systemctl restart cage-vnc.service || true

for _ in $(seq 1 50); do
  ip route show default | grep -q 'dev tun0' && exit 0
  sleep 0.2
done
echo "隧道没有启动" >&2
journalctl -u cage-tunnel.service -n 20 --no-pager >&2
exit 1
