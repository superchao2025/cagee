#!/bin/bash
# 构建修补版 vfkit：官方 v0.6.4 源码 + vz 描述符补丁 + 接收循环补丁 + 运行中增减共享目录的补丁。
# 产物：~/.cagemate/bin/vfkit-patched 与 vfkit-patched.sha256（可用 CAGEMATE_HOME 改目录）。
# 需要 Go 1.25 以上（brew install go）和 Xcode 命令行工具。
set -euo pipefail

VFKIT_VERSION=v0.6.4
VFKIT_SHA256=ff496bd6ee6772ed070f286c4282a8a2e2f5231d4f8e98b2255b883ba69af42d
VZ_VERSION=v3.7.1
VZ_SHA256=06c35cf3ebf82068c6c3cc601e21f90abb5ae33bbc3e34e3e09416e7434ff336

ROOT=$(cd "$(dirname "$0")/.." && pwd)
DEST="${CAGEMATE_HOME:-$HOME/.cagemate}/bin"
WORK=$(mktemp -d "${TMPDIR:-/tmp}/cagemate-vfkit.XXXXXX")
trap 'rm -rf "$WORK"' EXIT

GO=${GO:-$(command -v go || echo /opt/homebrew/bin/go)}
if [ ! -x "$GO" ]; then
  echo "找不到 go，请先安装：brew install go" >&2
  exit 1
fi

fetch() { # url sha256 dest
  curl -fsSL --retry 3 --proto =https -o "$3" "$1"
  local got
  got=$(shasum -a 256 "$3" | awk '{print $1}')
  if [ "$got" != "$2" ]; then
    echo "$3 校验和不匹配：$got" >&2
    exit 1
  fi
}

echo "下载 vfkit $VFKIT_VERSION 与 vz $VZ_VERSION 源码"
fetch "https://github.com/crc-org/vfkit/archive/refs/tags/$VFKIT_VERSION.tar.gz" "$VFKIT_SHA256" "$WORK/vfkit.tgz"
fetch "https://github.com/Code-Hex/vz/archive/refs/tags/$VZ_VERSION.tar.gz" "$VZ_SHA256" "$WORK/vz.tgz"
tar -xzf "$WORK/vfkit.tgz" -C "$WORK"
tar -xzf "$WORK/vz.tgz" -C "$WORK"
mv "$WORK/vfkit-${VFKIT_VERSION#v}" "$WORK/vfkit"
mv "$WORK/vz-${VZ_VERSION#v}" "$WORK/vz"

echo "应用补丁"
(cd "$WORK" && patch -p0 -s < "$ROOT/patches/vz/0001-own-the-virtio-socket-descriptor.patch")
(cd "$WORK" && patch -p0 -s < "$ROOT/patches/vz/0002-virtio-socket-half-close.patch")
(cd "$WORK" && patch -p0 -s < "$ROOT/patches/vz/0003-replace-directory-share.patch")
(cd "$WORK" && patch -p0 -s < "$ROOT/patches/vfkit/0001-keep-accepting-after-errors.patch")
(cd "$WORK" && patch -p0 -s < "$ROOT/patches/vfkit/0002-dynamic-shares.patch")

echo "编译"
# 不用默认的 ~/go/pkg/mod：它会被当成本机编译的依赖目录，多占一个共享设备。
export GOMODCACHE="${GOMODCACHE:-$HOME/Library/Caches/cagemate-go-mod}"
cd "$WORK/vfkit"
"$GO" mod edit -replace github.com/Code-Hex/vz/v3=../vz
"$GO" mod tidy
# 与官方 Makefile 相同的编译与签名参数；本机是 Apple 芯片，只编译 arm64。
CGO_ENABLED=1 CGO_CFLAGS=-mmacosx-version-min=13.0 GOOS=darwin GOARCH=arm64 \
  "$GO" build -ldflags "-X github.com/crc-org/vfkit/pkg/cmdline.gitVersion=$VFKIT_VERSION-cagemate" -o "$WORK/vfkit-patched" ./cmd/vfkit
codesign -f --entitlements vf.entitlements -s - "$WORK/vfkit-patched"
"$WORK/vfkit-patched" --version

mkdir -p "$DEST"
chmod 700 "$DEST"
install -m 700 "$WORK/vfkit-patched" "$DEST/vfkit-patched"
(cd "$DEST" && shasum -a 256 vfkit-patched | awk '{print $1}' > vfkit-patched.sha256)
chmod 600 "$DEST/vfkit-patched.sha256"
echo "已安装 $DEST/vfkit-patched（重启虚拟机后生效）"
