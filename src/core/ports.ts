// 发现虚拟机内监听的服务，经 SSH 主连接映射到本机回环地址。
import { execFile, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import { paths } from "./paths";
import { killGroup, spawnSsh } from "./vm/sshGroup";

export const PORT_OFFSET = 10_000;
export const MIN_GUEST_PORT = 1024;
export const MAX_GUEST_PORT = 32_767;
/** 网关桥接、MCP 代理桥接、adb 桥接和浏览器显示端口，不映射到本机。 */
export const INTERNAL_PORTS = new Set([1080, 1085, 5037, 5901]);
export const POLL_MS = 2_000;
export const GRACE_MS = 6_000;

export type GuestHost = "127.0.0.1" | "::1";

export interface GuestListen {
  port: number;
  host: GuestHost;
}

export interface PortMapping {
  guest: number;
  host: number | null;
  state: "mapped" | "conflict";
}

export interface PortForwarderLike {
  start(): Promise<void>;
  stop(): Promise<void>;
  list(): PortMapping[];
  /** 把虚拟机 127.0.0.1:guest 接到本机 127.0.0.1:host。 */
  reverse(guest: number, host: number): Promise<void>;
  unreverse(guest: number): Promise<void>;
  /** 虚拟机端口已接到本机时返回本机端口。 */
  reverseTarget(guest: number): number | undefined;
  restore(): Promise<void>;
  /** 立即执行一轮端口发现。 */
  tick(): Promise<void>;
}

export interface PortIo {
  listGuest(): Promise<string>;
  hostOccupied(port: number): Promise<boolean>;
  hostStolen(port: number): Promise<boolean>;
  forward(guest: GuestListen, hostPort: number): Promise<void>;
  cancel(guest: GuestListen, hostPort: number): Promise<void>;
  reverse(guestPort: number, hostPort: number): Promise<void>;
  cancelReverse(guestPort: number, hostPort: number): Promise<void>;
  ensureMaster(): Promise<void>;
  closeMaster(): Promise<void>;
}

interface LiveMapping {
  guest: number;
  target: GuestHost;
  host: number | null;
  state: "mapped" | "conflict";
  missingSince: number | null;
  nextHost: number;
}

export function shouldMapPort(port: number): boolean {
  return Number.isInteger(port) && port >= MIN_GUEST_PORT && port <= MAX_GUEST_PORT && !INTERNAL_PORTS.has(port);
}

function parseLocal(token: string): { address: string; port: number } | undefined {
  const bracket = /^\[([^\]]+)\]:(\d+)$/.exec(token);
  if (bracket) return { address: bracket[1]!, port: Number(bracket[2]) };
  const plain = /^(\*|[\d.]+):(\d+)$/.exec(token);
  if (plain) return { address: plain[1]!, port: Number(plain[2]) };
  return undefined;
}

function classifyAddress(address: string): "v4" | "v6" | "skip" {
  const name = address.toLowerCase();
  if (name === "*" || name === "0.0.0.0" || name === "127.0.0.1") return "v4";
  if (name === "::" || name === "::1" || name === "::ffff:127.0.0.1" || name === "::ffff:0.0.0.0") return "v6";
  return "skip";
}

/** 解析 `ss -Hltn` 输出；同一端口同时有 IPv4 时优先走 127.0.0.1。 */
export function parseSsListen(output: string): GuestListen[] {
  const found = new Map<number, { v4: boolean; v6: boolean }>();
  for (const line of output.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("State") || trimmed.startsWith("Netid")) continue;
    const tokens = trimmed.split(/\s+/);
    const local = tokens.map(parseLocal).find((item) => item);
    if (!local || !shouldMapPort(local.port)) continue;
    const kind = classifyAddress(local.address);
    if (kind === "skip") continue;
    const current = found.get(local.port) ?? { v4: false, v6: false };
    current[kind] = true;
    found.set(local.port, current);
  }
  return [...found.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([port, flags]) => ({ port, host: flags.v4 ? "127.0.0.1" : "::1" }));
}

/** `ss -Hltn` 里所有正在监听的端口，不做任何过滤。 */
export function listeningPorts(output: string): Set<number> {
  const ports = new Set<number>();
  for (const line of output.split("\n")) {
    const local = line.trim().split(/\s+/).map(parseLocal).find((item) => item);
    if (local) ports.add(local.port);
  }
  return ports;
}

/** 从 start 起按固定偏移寻找空闲本机端口；超过 65535 则失败。 */
export async function allocateHostPort(
  start: number,
  occupied: (port: number) => boolean | Promise<boolean>,
  reserved: ReadonlySet<number> = new Set(),
): Promise<number | null> {
  for (let port = start; port <= 65_535; port += PORT_OFFSET) {
    if (reserved.has(port)) continue;
    if (await occupied(port)) continue;
    return port;
  }
  return null;
}

function connectable(host: string, port: number, timeoutMs = 200): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect({ host, port });
    const finish = (value: boolean) => {
      socket.removeAllListeners();
      socket.destroy();
      resolve(value);
    };
    socket.setTimeout(timeoutMs, () => finish(true));
    socket.once("connect", () => finish(true));
    socket.once("error", () => finish(false));
  });
}

export async function hostPortOccupied(port: number): Promise<boolean> {
  if (await connectable("127.0.0.1", port)) return true;
  return connectable("::1", port);
}

function lsofListeners(port: number): Promise<string[]> {
  return new Promise((resolve) => {
    execFile("/usr/sbin/lsof", ["-nP", `-iTCP:${port}`, "-sTCP:LISTEN", "-Fcn"], { timeout: 3_000 }, (err, stdout) => {
      if (err && !stdout) return resolve([]);
      const commands: string[] = [];
      for (const line of stdout.split("\n")) {
        if (line.startsWith("c")) commands.push(line.slice(1));
      }
      resolve(commands);
    });
  });
}

/** 本机该端口上出现了非 ssh 的监听进程。 */
export async function hostPortStolen(port: number): Promise<boolean> {
  const commands = await lsofListeners(port);
  return commands.some((name) => name !== "ssh");
}

function runSsh(args: string[], timeoutMs = 15_000): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawnSsh(args, { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      killGroup(child);
      reject(new Error("SSH 转发命令超时"));
    }, timeoutMs);
    child.stdout!.on("data", (chunk: Buffer) => (stdout += chunk.toString()));
    child.stderr!.on("data", (chunk: Buffer) => (stderr = (stderr + chunk.toString()).slice(-2000)));
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
  });
}

function muxPrefix(): string[] {
  return ["-F", paths.sshConfig, "-o", "ClearAllForwardings=no", "-o", `ControlPath=${paths.sshMux}`];
}

function muxControl(extra: string[]): string[] {
  return [...muxPrefix(), ...extra, "cage"];
}

function muxCommand(command: string): string[] {
  return [...muxPrefix(), "-T", "-o", "BatchMode=yes", "cage", command];
}

function destination(guest: GuestListen): string {
  return guest.host === "::1" ? `[::1]:${guest.port}` : `127.0.0.1:${guest.port}`;
}

function forwardSpecs(guest: GuestListen, hostPort: number): string[] {
  const target = destination(guest);
  return [`127.0.0.1:${hostPort}:${target}`, `[::1]:${hostPort}:${target}`];
}

export class SshPortIo implements PortIo {
  private master: ChildProcess | undefined;

  async listGuest(): Promise<string> {
    const result = await runSsh(muxCommand("ss -Hltn"));
    if (result.code !== 0) throw new Error(result.stderr.trim() || "无法列出虚拟机监听端口");
    return result.stdout;
  }

  hostOccupied(port: number): Promise<boolean> {
    return hostPortOccupied(port);
  }

  hostStolen(port: number): Promise<boolean> {
    return hostPortStolen(port);
  }

  async forward(guest: GuestListen, hostPort: number): Promise<void> {
    const [v4, v6] = forwardSpecs(guest, hostPort);
    const first = await runSsh(muxControl(["-O", "forward", "-L", v4!]));
    if (first.code !== 0) throw new Error(first.stderr.trim() || `无法映射本机端口 ${hostPort}`);
    const second = await runSsh(muxControl(["-O", "forward", "-L", v6!]));
    if (second.code !== 0) {
      // IPv6 回环不可用时仍保留 IPv4 映射。
    }
  }

  async cancel(guest: GuestListen, hostPort: number): Promise<void> {
    for (const spec of forwardSpecs(guest, hostPort)) {
      await runSsh(muxControl(["-O", "cancel", "-L", spec])).catch(() => undefined);
    }
  }

  async reverse(guestPort: number, hostPort: number): Promise<void> {
    const result = await runSsh(muxControl(["-O", "forward", "-R", `127.0.0.1:${guestPort}:127.0.0.1:${hostPort}`]));
    if (result.code !== 0) throw new Error(result.stderr.trim() || `无法在虚拟机监听端口 ${guestPort}`);
  }

  async cancelReverse(guestPort: number, hostPort: number): Promise<void> {
    await runSsh(muxControl(["-O", "cancel", "-R", `127.0.0.1:${guestPort}:127.0.0.1:${hostPort}`])).catch(() => undefined);
  }

  async ensureMaster(): Promise<void> {
    if (this.master && this.master.exitCode === null && this.master.signalCode === null) {
      const check = await runSsh(muxControl(["-O", "check"]), 5_000).catch(() => ({ code: 1, stdout: "", stderr: "" }));
      if (check.code === 0) return;
      await this.closeMaster();
    }
    fs.rmSync(paths.sshMux, { force: true });
    const child = spawnSsh(muxControl(["-N", "-T", "-o", "BatchMode=yes", "-o", "ControlMaster=yes", "-o", "ControlPersist=no"]), {
      stdio: ["ignore", "ignore", "pipe"],
    });
    this.master = child;
    const started = Date.now();
    while (Date.now() - started < 10_000) {
      if (child.exitCode !== null || child.signalCode !== null) throw new Error("SSH 主连接已退出");
      const check = await runSsh(muxControl(["-O", "check"]), 2_000).catch(() => ({ code: 1, stdout: "", stderr: "" }));
      if (check.code === 0) return;
      await new Promise((resolve) => setTimeout(resolve, 150));
    }
    await this.closeMaster();
    throw new Error("SSH 主连接启动超时");
  }

  async closeMaster(): Promise<void> {
    const child = this.master;
    this.master = undefined;
    if (child && child.exitCode === null && child.signalCode === null) {
      await runSsh(muxControl(["-O", "exit"]), 3_000).catch(() => undefined);
      if (child.exitCode === null && child.signalCode === null) killGroup(child);
    }
    fs.rmSync(paths.sshMux, { force: true });
  }
}

export class NoopPortForwarder implements PortForwarderLike {
  async start(): Promise<void> {}
  async stop(): Promise<void> {}
  list(): PortMapping[] {
    return [];
  }
  private readonly reversed = new Map<number, number>();
  async reverse(guest: number, host: number): Promise<void> {
    this.reversed.set(guest, host);
  }
  async unreverse(guest: number): Promise<void> {
    this.reversed.delete(guest);
  }
  reverseTarget(guest: number): number | undefined {
    return this.reversed.get(guest);
  }
  async restore(): Promise<void> {}
  async tick(): Promise<void> {}
}

export class PortForwarder implements PortForwarderLike {
  private readonly io: PortIo;
  private readonly log: (message: string) => void;
  private readonly now: () => number;
  private readonly mappings = new Map<number, LiveMapping>();
  /** 虚拟机端口 → 本机端口。这些端口在虚拟机里由 sshd 监听，不能再映射回本机。 */
  private readonly reversed = new Map<number, number>();
  private timer: NodeJS.Timeout | undefined;
  private ticking = false;
  private wanted = false;

  constructor(options: { io?: PortIo; log?: (message: string) => void; now?: () => number } = {}) {
    this.io = options.io ?? new SshPortIo();
    this.log = options.log ?? (() => undefined);
    this.now = options.now ?? Date.now;
  }

  list(): PortMapping[] {
    return [...this.mappings.values()]
      .filter((item) => item.missingSince == null)
      .sort((a, b) => a.guest - b.guest)
      .map((item) => ({ guest: item.guest, host: item.host, state: item.state }));
  }

  async start(): Promise<void> {
    this.wanted = true;
    if (this.timer) return;
    await this.tick();
    this.timer = setInterval(() => void this.tick(), POLL_MS);
    this.timer.unref();
  }

  async stop(): Promise<void> {
    this.wanted = false;
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    for (const mapping of this.mappings.values()) {
      if (mapping.host != null) {
        await this.io.cancel({ port: mapping.guest, host: mapping.target }, mapping.host).catch(() => undefined);
      }
    }
    this.mappings.clear();
    await this.io.closeMaster().catch(() => undefined);
  }

  reverseTarget(guest: number): number | undefined {
    return this.reversed.get(guest);
  }

  async reverse(guest: number, host: number): Promise<void> {
    const current = this.reversed.get(guest);
    if (current === host) return;
    await this.io.ensureMaster();
    if (current != null) await this.unreverse(guest);
    // 先登记，避免映射循环在建立过程中把它当成虚拟机服务。
    this.reversed.set(guest, host);
    try {
      await this.io.reverse(guest, host);
    } catch (err) {
      // 端口被虚拟机里的服务占用时，它原有的本机映射保持不变。
      this.reversed.delete(guest);
      throw err;
    }
    const mapping = this.mappings.get(guest);
    if (mapping) {
      if (mapping.host != null) await this.io.cancel({ port: guest, host: mapping.target }, mapping.host).catch(() => undefined);
      this.mappings.delete(guest);
    }
  }

  async unreverse(guest: number): Promise<void> {
    const host = this.reversed.get(guest);
    if (host == null) return;
    await this.io.cancelReverse(guest, host).catch(() => undefined);
    this.reversed.delete(guest);
  }

  /** 主连接重建后反向转发会丢失，补上。由设备与 Docker 通道定时调用。 */
  async restore(): Promise<void> {
    if (this.reversed.size === 0) return;
    await this.io.ensureMaster();
    const open = listeningPorts(await this.io.listGuest());
    for (const [guest, host] of this.reversed) {
      if (!open.has(guest)) {
        await this.io.reverse(guest, host).catch((err: Error) => this.log(`恢复端口 ${guest} 失败：${err.message}`));
      }
    }
  }

  /** 执行一轮发现与映射；测试可直接调用。 */
  async tick(): Promise<void> {
    if (!this.wanted || this.ticking) return;
    this.ticking = true;
    try {
      await this.sync();
    } catch (err) {
      this.log(`端口映射失败：${(err as Error).message}`);
    } finally {
      this.ticking = false;
    }
  }

  private async sync(): Promise<void> {
    await this.io.ensureMaster();
    const output = await this.io.listGuest();
    const listeners = parseSsListen(output).filter((item) => !this.reversed.has(item.port));
    const present = new Map(listeners.map((item) => [item.port, item]));
    const now = this.now();

    for (const mapping of this.mappings.values()) {
      const live = present.get(mapping.guest);
      if (live) {
        mapping.missingSince = null;
        mapping.target = live.host;
      } else if (mapping.missingSince == null) {
        mapping.missingSince = now;
      }
    }

    for (const mapping of [...this.mappings.values()]) {
      if (mapping.missingSince != null && now - mapping.missingSince >= GRACE_MS) {
        if (mapping.host != null) {
          await this.io.cancel({ port: mapping.guest, host: mapping.target }, mapping.host).catch(() => undefined);
        }
        this.mappings.delete(mapping.guest);
      }
    }

    for (const mapping of this.mappings.values()) {
      if (mapping.host == null || mapping.missingSince != null) continue;
      if (!(await this.io.hostStolen(mapping.host))) continue;
      this.log(`本机端口 ${mapping.host} 已被占用，虚拟机 ${mapping.guest} 继续偏移`);
      await this.io.cancel({ port: mapping.guest, host: mapping.target }, mapping.host).catch(() => undefined);
      mapping.nextHost = mapping.host + PORT_OFFSET;
      mapping.host = null;
      mapping.state = "conflict";
    }

    const reserved = new Set(
      [...this.mappings.values()].flatMap((item) => (item.host != null ? [item.host] : [])),
    );

    for (const listen of listeners) {
      let mapping = this.mappings.get(listen.port);
      if (!mapping) {
        mapping = {
          guest: listen.port,
          target: listen.host,
          host: null,
          state: "conflict",
          missingSince: null,
          nextHost: listen.port + PORT_OFFSET,
        };
        this.mappings.set(listen.port, mapping);
      }
      mapping.target = listen.host;
      if (mapping.host != null) continue;
      await this.bind(mapping, reserved);
    }
  }

  private async bind(mapping: LiveMapping, reserved: Set<number>): Promise<void> {
    for (;;) {
      const host = await allocateHostPort(mapping.nextHost, (port) => this.io.hostOccupied(port), reserved);
      if (host == null) {
        mapping.host = null;
        mapping.state = "conflict";
        return;
      }
      try {
        await this.io.forward({ port: mapping.guest, host: mapping.target }, host);
        mapping.host = host;
        mapping.state = "mapped";
        mapping.nextHost = host;
        reserved.add(host);
        return;
      } catch (err) {
        this.log(`映射 ${mapping.guest} → ${host} 失败：${(err as Error).message}`);
        mapping.nextHost = host + PORT_OFFSET;
        reserved.add(host);
      }
    }
  }
}
