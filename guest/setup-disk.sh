#!/bin/bash
# 宿主把 disk.raw 扩大后，把根分区和文件系统扩到整块盘。
set -euo pipefail

disk=/dev/vda
part=1
part_dev="${disk}${part}"

if [ -e /sys/block/vda/device/rescan ]; then
  echo 1 >/sys/block/vda/device/rescan || true
fi

if command -v growpart >/dev/null; then
  growpart "$disk" "$part" || true
fi

resize2fs "$part_dev"
