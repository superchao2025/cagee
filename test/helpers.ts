// 测试公共设施：隔离的数据目录，以及一个“全部检查都应通过”的假虚拟机。
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Guest, VmLayout } from "../src/core/checks/runner";
import { mountDependencies, outermostDirs, type Config } from "../src/core/config";
import type { VmLike } from "../src/core/daemon";
import type { Gate } from "../src/core/gateway/gate";
import { paths } from "../src/core/paths";

export const EXIT_IP = "8.8.8.8";

export function tempDir(prefix = "cg-"): string {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

export const location = (ip: string, countryCode = "US") => ({
  ip,
  countryCode,
  region: "California",
  city: "San Jose",
  timezone: "America/Los_Angeles",
  source: "test",
});

const offset = (timezone: string) => {
  const at = new Date();
  const local = new Date(at.toLocaleString("en-US", { timeZone: timezone }));
  const utc = new Date(at.toLocaleString("en-US", { timeZone: "UTC" }));
  return Math.round((utc.getTime() - local.getTime()) / 60_000);
};

export class FakeGuest implements Guest {
  config!: Config;
  /** 覆盖 boundary 探针的返回值，用来模拟隔离被破坏。 */
  boundaryOverride: Record<string, unknown> = {};
  exitIp = EXIT_IP;

  constructor(private gate: Gate) {}

  async applyRegion(config: Config): Promise<void> {
    this.config = config;
  }

  async probe(phase: "boundary" | "network" | "environment", params: Record<string, any>): Promise<Record<string, any>> {
    const { counters } = this.gate;
    if (phase === "boundary") {
      counters.tcpDenied += 1;
      counters.privateDenied += 1;
      counters.udpDenied += 1;
      counters.dnsDenied += 1;
      fs.writeFileSync(path.join(paths.probe, "shared.txt"), `${params.challenge}:guest`);
      return {
        interfaces: ["lo", "tun0"],
        public_connected: false,
        host_reached: [],
        link_local_connected: false,
        udp_attempted: true,
        udp_answered: false,
        dns_udp_answered: false,
        dns_tcp_answered: false,
        dot_connected: false,
        ipv6_connected: false,
        ipv6_global_addresses: 0,
        ipv6_default_routes: 0,
        resolvers: ["198.18.0.2"],
        mounts: [{ tag: "cageprobe" }],
        private_file: "unreachable",
        shared_file: "ok",
        ...this.boundaryOverride,
      };
    }
    if (phase === "network") {
      if (this.gate.fault) {
        counters.faultTcp += 1;
        counters.faultDns += 1;
        return { egress: { status: 503 }, dns: { status: 503 } };
      }
      counters.probeTcp += 1;
      counters.probeDns += 1;
      return { egress: { status: 200, body: JSON.stringify({ ip: this.exitIp }) }, dns: { status: 200 } };
    }
    const { timezone, locale } = this.config;
    return {
      timezone_file: timezone,
      localtime_target: `/usr/share/zoneinfo/${timezone}`,
      tz: timezone,
      lang: locale,
      lc_all: locale,
      locale_loadable: true,
      utc_offset_minutes: offset(timezone),
    };
  }

  async browserDump(network: boolean): Promise<string> {
    const value: Record<string, unknown> = {
      timezone: this.config.timezone,
      offset: offset(this.config.timezone),
      language: this.config.language,
      platform: "Linux aarch64",
    };
    if (network) {
      if (this.gate.fault) {
        this.gate.counters.faultTcp += 1;
        value.status = 503;
      } else {
        value.status = 200;
        value.body = JSON.stringify({ ip: this.exitIp });
      }
    }
    return `<body>CAGE:${Buffer.from(JSON.stringify(value)).toString("base64")}:EGAC</body>`;
  }
}

export class FakeVm implements VmLike {
  running = false;
  mountedWorkspaces: string[] = [];
  mountedDependencies: string[] = [];
  appliedHostBuild = false;
  appliedCpus = 0;
  appliedMemoryMiB = 0;
  appliedDiskGiB = 0;
  appliedSwapGiB = 0;
  missing: Array<"base" | "claude" | "cursor" | "codex"> = [];
  holdInstall: Promise<void> | undefined;
  readonly guest: FakeGuest;

  constructor(gate: Gate) {
    this.guest = new FakeGuest(gate);
  }

  async start(config: Config): Promise<void> {
    this.running = true;
    this.mountedWorkspaces = outermostDirs([...(config.shareRoots ?? []), ...config.workspaces]);
    this.mountedDependencies = mountDependencies(config);
    this.appliedHostBuild = config.hostBridge.hostBuild;
    this.appliedCpus = config.vm.cpus;
    this.appliedMemoryMiB = config.vm.memoryMiB;
    this.appliedDiskGiB = config.vm.diskGiB;
    this.appliedSwapGiB = config.vm.swapGiB;
  }

  async stop(): Promise<void> {
    this.running = false;
    this.mountedWorkspaces = [];
    this.mountedDependencies = [];
    this.appliedCpus = 0;
    this.appliedMemoryMiB = 0;
    this.appliedDiskGiB = 0;
    this.appliedSwapGiB = 0;
  }

  onExit(): void {}

  async layout(): Promise<VmLayout> {
    return { nics: 0, shares: [{ tag: "cageprobe", path: paths.probe }] };
  }

  async missingComponents() {
    return [...this.missing];
  }

  async installComponent(
    component: "base" | "claude" | "cursor" | "codex",
    progress: (update: { message: string; progress: number | null }) => void,
  ): Promise<void> {
    progress({ message: `正在安装 ${component}`, progress: 20 });
    if (this.holdInstall) await this.holdInstall;
    this.missing = this.missing.filter((name) => name !== component);
    progress({ message: `${component} 安装完成`, progress: 100 });
  }
}
