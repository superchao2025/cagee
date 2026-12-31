#!/bin/bash
# 虚拟机默认没有交换区。内存耗尽时内核会直接杀掉 Chromium 等进程。
# 参数为交换区大小（G）；0 表示关闭。开机时由 setup-tunnel.sh 调用。
set -euo pipefail

swapfile=/swapfile
size_gb="${1:-16}"
fstab_line="$swapfile none swap sw 0 0"

case "$size_gb" in
  ''|*[!0-9]*) echo "交换区大小无效：$size_gb" >&2; exit 2 ;;
esac

remove_fstab() {
  if [ -f /etc/fstab ]; then
    grep -vE "^${swapfile}[[:space:]]" /etc/fstab >/etc/fstab.cagee || true
    mv /etc/fstab.cagee /etc/fstab
  fi
}

ensure_fstab() {
  if ! grep -qE "^${swapfile}[[:space:]]" /etc/fstab; then
    printf '%s\n' "$fstab_line" >>/etc/fstab
  fi
}

current_size() {
  if [ -f "$swapfile" ]; then
    stat -c %s "$swapfile"
  else
    echo 0
  fi
}

if [ "$size_gb" -eq 0 ]; then
  if swapon --noheadings --show=NAME | grep -qx "$swapfile"; then
    swapoff "$swapfile"
  fi
  rm -f "$swapfile"
  remove_fstab
  exit 0
fi

size_bytes=$((size_gb * 1024 * 1024 * 1024))

if swapon --noheadings --show=NAME | grep -qx "$swapfile"; then
  if [ "$(current_size)" -eq "$size_bytes" ]; then
    ensure_fstab
    exit 0
  fi
  swapoff "$swapfile"
fi

if [ -f "$swapfile" ] && [ "$(current_size)" -ne "$size_bytes" ]; then
  rm -f "$swapfile"
fi

if [ ! -f "$swapfile" ]; then
  avail_bytes=$(df -B1 --output=avail / | tail -n 1 | tr -d ' ')
  needed_bytes=$((size_bytes + 512 * 1024 * 1024))
  if [ "$avail_bytes" -lt "$needed_bytes" ]; then
    echo "根分区剩余空间不足，无法创建 ${size_gb}G 交换区" >&2
    exit 0
  fi
  if ! fallocate -l "${size_gb}G" "$swapfile"; then
    dd if=/dev/zero of="$swapfile" bs=1M count=$((size_gb * 1024)) status=none
  fi
  chmod 600 "$swapfile"
  mkswap "$swapfile" >/dev/null
fi

chmod 600 "$swapfile"
swapon "$swapfile"
ensure_fstab
