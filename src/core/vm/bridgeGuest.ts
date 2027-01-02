// 虚拟机内与设备、Docker、本机构建相关的附加组件、环境变量和命令垫片。
import path from "node:path";
import { GENERAL_AGENT_GUIDE } from "../agentConfig";
import type { HostBridgeConfig } from "../config";
import { SHIM_TOOLS } from "../hostBridge/build";
import { GENERAL_AGENT_DIR } from "../quickActions";
import { quote } from "./ssh";

export const extras = ["adb", "docker", "dockerd", "mcp", "kubectl"] as const;
export type Extra = (typeof extras)[number];

const LIB = "/usr/local/lib/cage";
export const CONTEXT_FILE = "/etc/cagee/context.md";
/** 转到本机执行的同名命令。 */
const MAC_BIN = `${LIB}/mac-bin`;
/** 默认路径是到本机 Docker 的通道，虚拟机内的引擎另用一个套接字。 */
const HOST_DOCKER = "unix:///run/docker.sock";
const VM_DOCKER = "unix:///run/docker-vm.sock";
/** 通道只支持经典构建接口，也不能跑 Testcontainers 的清理容器。 */
const HOST_DOCKER_ENV = ["DOCKER_BUILDKIT=0", "TESTCONTAINERS_RYUK_DISABLED=true"];
const VM_DOCKER_ENV = [`DOCKER_HOST=${VM_DOCKER}`, "DOCKER_BUILDKIT=1"];

/** stdioMcp：有启用中的本地命令型 MCP 服务，需要 npx 和 uvx。 */
export function requiredExtras(bridge: HostBridgeConfig, stdioMcp = false): Extra[] {
  return extras.filter((name) => {
    if (name === "mcp") return stdioMcp;
    if (name === "kubectl") return true;
    if (name === "dockerd") return bridge.docker && bridge.dockerPrefer === "vm";
    // 本机构建开启后 adb 也在本机执行，虚拟机不用再装。
    return name === "adb" ? bridge.adb && !bridge.hostBuild : bridge[name];
  });
}

/** 读出已安装标记，返回还缺的组件。 */
export function missingExtras(required: Extra[], markers: string): Extra[] {
  const installed = new Set(markers.split("\n").map((line) => line.split("=")[0]));
  return required.filter((name) => !installed.has(`installed-${name}`));
}

export const MARKERS_COMMAND =
  'for f in /var/lib/cage/installed-*; do [ -e "$f" ] && printf \'%s=%s\\n\' "${f##*/}" "$(head -n 1 "$f")"; done; true';

export interface BridgeGuestOptions {
  bridge: HostBridgeConfig;
  hostHome: string;
  /** 每个会话的通用说明。 */
  context: string;
}

/** docker-mac、docker-vm 固定连某一个引擎，不受优先设置影响。 */
function dockerCommands(bridge: HostBridgeConfig): string[] {
  const wrapper = (name: string, env: string[]) => [
    `printf '%s\\n' '#!/bin/sh' ${quote(`${env.join(" ")} exec /usr/bin/docker "$@"`)} > /usr/local/bin/${name}`,
    `chmod 755 /usr/local/bin/${name}`,
  ];
  const installed = "[ -e /var/lib/cage/installed-dockerd ]";
  const service = "docker.service >/dev/null 2>&1 || true";
  if (!bridge.docker) {
    return ["rm -f /usr/local/bin/docker-mac /usr/local/bin/docker-vm", `if ${installed}; then systemctl disable --now ${service}; fi`];
  }
  return [
    ...wrapper("docker-mac", [`DOCKER_HOST=${HOST_DOCKER}`, ...HOST_DOCKER_ENV]),
    // 装过引擎就一直可用，切回优先本机时里面的容器不受影响。
    `if ${installed}; then`,
    ...wrapper("docker-vm", VM_DOCKER_ENV),
    `systemctl enable --now ${service}`,
    "fi",
  ];
}

/** 以 root 执行：按开关写环境变量、放置转到本机的命令、更新会话说明。可重复执行。 */
export function bridgeScript({ bridge, hostHome, context }: BridgeGuestOptions): string {
  const envDir = "/etc/cagee/env.d";
  const write = (name: string, lines: string[]) => `printf '%s\\n' ${lines.map(quote).join(" ")} > ${envDir}/${name}.env`;
  const lines = ["set -e", `install -d -m 755 ${envDir}`, `rm -f ${envDir}/*.env`];

  if (bridge.docker) lines.push(write("docker", bridge.dockerPrefer === "vm" ? VM_DOCKER_ENV : HOST_DOCKER_ENV));
  lines.push(...dockerCommands(bridge));

  // 映射进来的本机 SDK 是 macOS 程序，按绝对路径调用其中的 adb、emulator 时也要转到本机。
  const sdkDirs = ["platform-tools", "emulator"].map((name) => quote(path.posix.join(hostHome, "Library", "Android", "sdk", name))).join(" ");
  if (bridge.hostBuild) {
    lines.push(
      write("build", ["CAGEMATE_HOST_BUILD=1"]),
      `install -d -m 755 ${MAC_BIN}`,
      `for name in ${SHIM_TOOLS.join(" ")}; do`,
      `  ln -sfn ${LIB}/mac-shim "${MAC_BIN}/$name"`,
      // 不覆盖用户自己装在这里的真实文件。
      `  if [ -L "/usr/local/bin/$name" ] || [ ! -e "/usr/local/bin/$name" ]; then ln -sfn "${MAC_BIN}/$name" "/usr/local/bin/$name"; fi`,
      "done",
      `for dir in ${sdkDirs}; do`,
      `  if [ -d "$dir" ] && ! mountpoint -q "$dir"; then mount --bind ${MAC_BIN} "$dir"; fi`,
      "done",
    );
  } else {
    lines.push(
      `find /usr/local/bin -maxdepth 1 -type l -lname '${MAC_BIN}/*' -delete`,
      `for dir in ${sdkDirs}; do`,
      '  if mountpoint -q "$dir"; then umount -l "$dir"; fi',
      "done",
      bridge.ios
        ? `ln -sfn ${LIB}/xcrun-shim /usr/local/bin/xcrun`
        : `if [ "$(readlink /usr/local/bin/xcrun)" = ${LIB}/xcrun-shim ]; then rm -f /usr/local/bin/xcrun; fi`,
    );
  }

  lines.push(
    `printf '%s\\n' ${quote(context)} > ${CONTEXT_FILE}`,
    // Claude Code 读系统级 CLAUDE.md；Cursor 从项目目录向上查找 AGENTS.md。/Users 本身只存在于虚拟机，不会写到本机。
    "install -d -m 755 /etc/claude-code /Users",
    `cp ${CONTEXT_FILE} /etc/claude-code/CLAUDE.md`,
    `cp ${CONTEXT_FILE} /Users/AGENTS.md`,
    // 通用 Agent 的工作目录，说明只对在这里开的会话生效。
    `install -d -o cage -g cage -m 755 ${GENERAL_AGENT_DIR}`,
    `printf '%s\\n' ${quote(GENERAL_AGENT_GUIDE)} > ${GENERAL_AGENT_DIR}/AGENTS.md`,
    `cp ${GENERAL_AGENT_DIR}/AGENTS.md ${GENERAL_AGENT_DIR}/CLAUDE.md`,
  );

  // 登录 shell 里也能拿到同样的变量。
  lines.push(
    `printf '%s\\n' ${quote(`for f in ${envDir}/*.env; do [ -r "$f" ] && { set -a; . "$f"; set +a; }; done`)} > /etc/profile.d/cagee-bridge.sh`,
  );
  return lines.join("\n");
}
