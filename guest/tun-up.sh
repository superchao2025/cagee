#!/bin/sh
# 隧道起来后把默认路由和 DNS 指向它；虚拟机没有网卡，这是唯一出口。
set -eu
ip link set tun0 up
ip route replace default dev tun0
rm -f /etc/resolv.conf
printf 'nameserver 198.18.0.2\n' >/etc/resolv.conf
