#!/bin/bash
# 缩小虚拟机硬盘。应用本身只支持扩大，需要先退出 Cagemate。
# 依赖：brew install e2fsprogs gptfdisk
# 用法：scripts/shrink-disk.sh <大小G> [磁盘副本]    给出副本时只处理副本，不改配置
set -euo pipefail

size_gb="${1:-}"
home="${CAGEMATE_HOME:-$HOME/.cagemate}"
live="$home/vm/disk.raw"
disk="${2:-$live}"
database="$home/cagemate.db"
legacy_config="$home/config.json"
backup="$disk.bak"
dev=""

die() {
  echo "$*" >&2
  exit 1
}

[[ "$size_gb" =~ ^[0-9]+$ ]] && [ "$size_gb" -ge 50 ] || die "用法：$0 <大小G，至少 50> [磁盘副本]"
[ -f "$disk" ] || die "找不到硬盘文件：$disk"
[ ! -e "$backup" ] || die "备份已存在：$backup。确认不需要后删除再试"

prefix="$(brew --prefix)"
sgdisk="$prefix/opt/gptfdisk/bin/sgdisk"
e2fsck="$prefix/opt/e2fsprogs/sbin/e2fsck"
resize2fs="$prefix/opt/e2fsprogs/sbin/resize2fs"
for tool in "$sgdisk" "$e2fsck" "$resize2fs"; do
  [ -x "$tool" ] || die "缺少工具，请先执行：brew install e2fsprogs gptfdisk"
done

! lsof "$disk" >/dev/null 2>&1 || die "硬盘正在使用，请先退出 Cagemate"
if [ "$disk" -ef "$live" ] && pgrep -f 'Cagemate\.app/Contents/MacOS/Cagemate|cli/index\.js daemon' >/dev/null; then
  die "请先退出 Cagemate；命令行守护进程用 cagemate shutdown 退出"
fi

new_bytes=$((size_gb * 1024 * 1024 * 1024))
[ "$new_bytes" -lt "$(/usr/bin/stat -f %z "$disk")" ] || die "硬盘已经不大于 ${size_gb}G"

info="$("$sgdisk" -i 1 "$disk")"
start="$(awk '/^First sector:/ {print $3}' <<<"$info")"
type="$(awk '/^Partition GUID code:/ {print $4}' <<<"$info")"
guid="$(awk '/^Partition unique GUID:/ {print $4}' <<<"$info")"
name="$(sed -n "s/^Partition name: '\(.*\)'\$/\1/p" <<<"$info")"
[ -n "$start" ] && [ -n "$type" ] && [ -n "$guid" ] || die "读不到根分区信息"
"$sgdisk" -p "$disk" | awk -v s="$start" '$1 ~ /^[0-9]+$/ && $2 + 0 > s + 0 {later = 1} END {exit later}' ||
  die "根分区后面还有其他分区，无法缩小"

# 末尾留给备份分区表，分区按 1M 对齐。
end=$(((new_bytes / 512 - 33) / 2048 * 2048 - 1))
sectors=$((end - start + 1))

finish() {
  local status=$?
  [ -z "$dev" ] || hdiutil detach "$dev" >/dev/null 2>&1 || true
  if [ "$status" -ne 0 ] && [ -f "$backup" ]; then
    mv -f "$backup" "$disk"
    echo "缩小失败，硬盘已恢复原样" >&2
  fi
}

attach() {
  dev="$(hdiutil attach -nomount -imagekey diskimage-class=CRawDiskImage "$disk" | awk 'NR == 1 {print $1}')"
  [ -b "${dev}s1" ] || die "没有识别到根分区"
}

detach() {
  hdiutil detach "$dev" >/dev/null
  dev=""
}

# e2fsck 返回 1 表示已修复。
check() {
  local rc=0
  "$e2fsck" -f -y "${dev}s1" || rc=$?
  [ "$rc" -le 1 ] || die "文件系统检查失败（$rc）"
}

# APFS 克隆：瞬时完成，不额外占空间。
cp -c "$disk" "$backup"
trap finish EXIT

attach
check
"$resize2fs" "${dev}s1" "${sectors}s"
check
detach

"$sgdisk" -d 1 -n "1:$start:$end" -t "1:$type" -u "1:$guid" -c "1:$name" "$disk" >/dev/null
/usr/bin/truncate -s "$new_bytes" "$disk"
# 截断后旧的备份分区表已丢失，这里的告警是预期的；结果由下一行校验。
"$sgdisk" -e "$disk" >/dev/null 2>&1
"$sgdisk" -v "$disk" | grep -q "No problems found" || die "分区表校验失败"

attach
"$e2fsck" -f -n "${dev}s1" || die "缩小后的文件系统校验失败"
detach

# 配置里的大小不改，下次启动会把硬盘扩回去。
if [ "$disk" -ef "$live" ]; then
  if [ -f "$database" ] && [ -n "$(/usr/bin/sqlite3 "$database" "SELECT 1 FROM documents WHERE key = 'config'" 2>/dev/null)" ]; then
    /usr/bin/sqlite3 -cmd ".timeout 5000" "$database" \
      "UPDATE documents SET value = json_set(value, '\$.vm.diskGiB', $size_gb), revision = revision + 1 WHERE key = 'config'"
  elif [ -f "$legacy_config" ]; then
    # 旧版本的数据还没导入数据库。
    jq --argjson size "$size_gb" '.vm.diskGiB = $size' "$legacy_config" >"$legacy_config.tmp"
    chmod 600 "$legacy_config.tmp"
    mv "$legacy_config.tmp" "$legacy_config"
  fi
fi

echo "硬盘已缩小到 ${size_gb}G。启动 Cagemate 确认正常后删除备份：rm '$backup'"
