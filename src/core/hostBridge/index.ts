// 设备与 Docker 通道的启停。各条通道独立于检查网关，各自由配置开关控制。
import fs from "node:fs";
import net from "node:net";
import type { HostBridgeConfig } from "../config";
import { paths } from "../paths";
import type { PortForwarderLike } from "../ports";
import type { EnvReply, Note } from "../toolchain/service";
import { AdbForwards, ADB_SERVER_PORT, ensureAdbServer, handleAdb, listDevices, type AdbContext, type AdbDevice } from "./adb";
import { handleBuild } from "./build";
import { Connections, listenUnix } from "./common";
import { createDockerProxy, findDockerSocket, listContainers, type ContainerSummary } from "./docker";
import { createIosProxy, findDeveloperDir } from "./ios";

export interface HostBridgeHost {
  config(): HostBridgeConfig;
  vmRunning(): boolean;
  paused(): boolean;
  /** 已共享给虚拟机的项目目录（真实路径）。 */
  shared(): string[];
  ports: PortForwarderLike;
  log(message: string): void;
  confirm(title: string, detail: string): Promise<boolean>;
  /** 本机编译环境管理（mac env …）。 */
  toolchain?(args: string[], note: Note): Promise<EnvReply>;
  /** agent 的 cagemate-mcp 命令。 */
  mcp?(args: string[], cwd: string): string | Promise<string>;
  /** agent 的 cagemate-config 命令。 */
  agentConfig?(args: string[], cwd: string, cancelled: () => boolean): Promise<string>;
  /** 以下供测试替换。 */
  adbPort?: number;
  dockerSocket?(): string | undefined;
}

export interface BridgeInfo {
  adb: { devices: (AdbDevice & { authorized: boolean })[]; error?: string };
  docker: { containers: ContainerSummary[]; error?: string };
  ios: { available: boolean };
}

type Kind = "adb" | "ios" | "docker" | "hostBuild";

const KINDS: Kind[] = ["adb", "ios", "docker", "hostBuild"];

const NAMES: Record<Kind, string> = { adb: "Android 设备", ios: "iOS 模拟器", docker: "Docker", hostBuild: "在 Mac 上编译和安装" };
const POLL_MS = 2_000;
/** 端口接入失败后隔一段时间再试。 */
const RETRY_MS = 30_000;

export class HostBridge {
  private readonly connections: Record<Kind, Connections> = { adb: new Connections(), ios: new Connections(), docker: new Connections(), hostBuild: new Connections() };
  private readonly servers: net.Server[] = [];
  private readonly forwards: AdbForwards;
  /** 为容器端口建立的映射。 */
  private readonly dockerPorts = new Set<number>();
  private readonly portErrors = new Set<string>();
  private readonly retryAfter = new Map<number, number>();
  private timer: NodeJS.Timeout | undefined;
  private queue: Promise<void> = Promise.resolve();
  private closed = false;
  private polling = false;
  private managing = false;

  constructor(private readonly host: HostBridgeHost) {
    this.forwards = new AdbForwards(host.ports, host.adbPort ?? ADB_SERVER_PORT);
  }

  blocked(kind: Kind): string | undefined {
    if (this.closed || !this.host.vmRunning()) return "Cagemate 环境未启动";
    if (this.host.paused()) return "Cagemate 网络已暂停，设备与 Docker 通道同时断开";
    if (!this.enabled(kind)) return `Cagemate 未开启 ${NAMES[kind]}，请在设置 → ${kind === "hostBuild" ? "编译与部署" : "设备与 Docker"} 中打开`;
    return undefined;
  }

  /** 本机构建要安装到设备，开启后 adb 通道一并可用。 */
  private enabled(kind: Kind): boolean {
    const config = this.host.config();
    return config[kind] || (kind === "adb" && config.hostBuild);
  }

  allowedDevice(_serial?: string): boolean {
    return true;
  }

  private dockerSocket(): string | undefined {
    return (this.host.dockerSocket ?? findDockerSocket)();
  }

  private adbContext(): AdbContext {
    const serverPort = this.host.adbPort ?? ADB_SERVER_PORT;
    return {
      blocked: () => this.blocked("adb"),
      allowed: (serial) => this.allowedDevice(serial),
      serverPort,
      ensureServer: () => ensureAdbServer(serverPort),
      hostPort: (guest) =>
        this.host.ports.reverseTarget(guest) ?? this.host.ports.list().find((item) => item.guest === guest)?.host ?? undefined,
      refreshPorts: () => this.host.ports.tick(),
      forwards: this.forwards,
    };
  }

  async listen(sockets = { adb: paths.adbSocket, ios: paths.iosSocket, docker: paths.dockerSocket, hostBuild: paths.buildSocket }): Promise<void> {
    const adb = net.createServer({ allowHalfOpen: true }, (client) => {
      this.connections.adb.track(client);
      handleAdb(client, this.adbContext());
    });
    const ios = createIosProxy(
      {
        blocked: () => this.blocked("ios"),
        shared: () => this.host.shared(),
        confirm: (title, detail) => this.host.confirm(title, detail),
      },
      this.connections.ios,
    );
    this.managing = this.host.config().dockerManage;
    const docker = createDockerProxy(
      {
        blocked: () => this.blocked("docker"),
        socket: () => this.dockerSocket(),
        shared: () => this.host.shared(),
        manage: () => this.host.config().dockerManage,
      },
      this.connections.docker,
    );
    const build = net.createServer((client) => {
      this.connections.hostBuild.track(client);
      handleBuild(client, {
        blocked: () => this.blocked("hostBuild"),
        // 共享临时目录里的脚本和工作目录同样可以在本机执行。
        shared: () => [...this.host.shared(), ...(fs.existsSync(paths.tmp) ? [fs.realpathSync(paths.tmp)] : [])],
        log: (message) => this.host.log(message),
        toolchain: this.host.toolchain?.bind(this.host),
        mcp: this.host.mcp?.bind(this.host),
        agentConfig: this.host.agentConfig?.bind(this.host),
        keepOpen: () => this.connections.hostBuild.untrack(client),
      });
    });
    for (const [server, socket] of [
      [adb, sockets.adb],
      [ios, sockets.ios],
      [docker, sockets.docker],
      [build, sockets.hostBuild],
    ] as const) {
      this.servers.push(server);
      await listenUnix(server, socket);
    }
    await this.refresh();
  }

  /** 按当前状态启停；状态或配置变化后调用。 */
  refresh(): Promise<void> {
    // 先同步断开不再允许的连接，端口清理随后排队执行。
    for (const kind of KINDS) {
      if (this.blocked(kind)) this.connections[kind].destroyAll();
    }
    // 收回操作权限时，已经接管的 exec、attach 连接也要断开。
    const manage = this.host.config().dockerManage;
    if (this.managing && !manage) this.connections.docker.destroyAll();
    this.managing = manage;
    this.queue = this.queue.then(() => this.apply()).catch((err: Error) => this.host.log(`设备与 Docker 通道：${err.message}`));
    return this.queue;
  }

  private async apply(): Promise<void> {
    if (this.blocked("adb")) await this.forwards.removeAll();
    if (this.blocked("docker")) await this.dropDockerPorts(new Set());
    const active = !this.closed && (!this.blocked("adb") || !this.blocked("docker"));
    if (active && !this.timer) {
      this.timer = setInterval(() => void this.poll(), POLL_MS);
      this.timer.unref();
      void this.poll();
    } else if (!active && this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
  }

  async poll(): Promise<void> {
    if (this.polling) return;
    this.polling = true;
    try {
      if (!this.blocked("docker")) await this.syncDockerPorts();
      if (this.host.vmRunning() && !this.host.paused()) await this.host.ports.restore();
    } catch (err) {
      this.report(`端口同步失败：${(err as Error).message}`);
    } finally {
      this.polling = false;
    }
  }

  /** 同一条错误只记一次。 */
  private report(message: string): void {
    if (this.portErrors.has(message)) return;
    this.portErrors.add(message);
    this.host.log(message);
  }

  private async dropDockerPorts(wanted: Set<number>): Promise<void> {
    for (const port of [...this.dockerPorts]) {
      if (wanted.has(port)) continue;
      await this.host.ports.unreverse(port);
      this.dockerPorts.delete(port);
    }
  }

  private async syncDockerPorts(): Promise<void> {
    const socket = this.dockerSocket();
    // 优先虚拟机内 Docker 时不接入本机容器端口，否则虚拟机里的容器会因端口被占而起不来。
    if (!socket || this.host.config().dockerPrefer === "vm") return this.dropDockerPorts(new Set());
    const wanted = new Set(
      (await listContainers(socket))
        .filter((item) => item.state === "running")
        .flatMap((item) => item.ports),
    );
    await this.dropDockerPorts(wanted);
    for (const port of wanted) {
      if (this.dockerPorts.has(port) || this.host.ports.reverseTarget(port) != null) continue;
      if (port < 1024) {
        this.report(`容器端口 ${port} 小于 1024，虚拟机里无法监听，请改用大于 1024 的本机端口`);
        continue;
      }
      if (this.blocked("docker")) return;
      if (Date.now() < (this.retryAfter.get(port) ?? 0)) continue;
      try {
        await this.host.ports.reverse(port, port);
        this.dockerPorts.add(port);
      } catch (err) {
        this.retryAfter.set(port, Date.now() + RETRY_MS);
        this.report(`容器端口 ${port} 未能接入虚拟机（虚拟机里可能已有服务占用）：${(err as Error).message}`);
      }
    }
  }

  /** 设置页和命令行用：本机当前的设备和容器。没开启的功能不去碰本机服务。 */
  async info(): Promise<BridgeInfo> {
    const info: BridgeInfo = { adb: { devices: [] }, docker: { containers: [] }, ios: { available: !!findDeveloperDir() } };
    const config = this.host.config();
    if (this.enabled("adb")) {
      const port = this.host.adbPort ?? ADB_SERVER_PORT;
      try {
        await ensureAdbServer(port);
        info.adb.devices = (await listDevices(port)).map((item) => ({ ...item, authorized: this.allowedDevice(item.serial) }));
      } catch (err) {
        info.adb.error = (err as Error).message;
      }
    }
    if (!config.docker) return info;
    const socket = this.dockerSocket();
    if (!socket) info.docker.error = "本机 Docker 没有运行";
    else {
      try {
        info.docker.containers = await listContainers(socket);
      } catch (err) {
        info.docker.error = (err as Error).message;
      }
    }
    return info;
  }

  async close(): Promise<void> {
    this.closed = true;
    await this.refresh();
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    for (const server of this.servers) server.close();
    this.servers.length = 0;
  }
}
