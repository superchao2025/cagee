// adb 过滤代理：虚拟机里的 adb 客户端经这里使用本机 adb 服务上的设备。
// 只认识白名单内的请求，其余一律拒绝；影响本机 adb 服务本身的请求（kill、connect、pair 等）不在其中。
import { execFile } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import type { PortForwarderLike } from "../ports";
import { Reader } from "./common";

export const ADB_SERVER_PORT = 5037;
/** ADB_SERVER_VERSION 41。客户端版本不一致时会尝试杀掉服务，通道关闭时也要能答对。 */
export const ADB_VERSION = "0029";

export interface AdbDevice {
  serial: string;
  state: string;
  model: string;
  transportId: string;
  emulator: boolean;
}

export interface AdbContext {
  /** 通道不可用时返回原因。 */
  blocked(): string | undefined;
  allowed(serial: string): boolean;
  serverPort: number;
  ensureServer(): Promise<void>;
  /** 虚拟机端口对应的本机端口，供 adb reverse 使用。 */
  hostPort(guestPort: number): number | undefined;
  /** 服务刚启动、端口还没映射时，立即跑一轮映射。 */
  refreshPorts(): Promise<void>;
  forwards: AdbForwards;
}

export const isEmulator = (serial: string) => /^emulator-\d+$/.test(serial);
const isUsb = (serial: string) => !isEmulator(serial) && !serial.includes(":") && !serial.includes("._adb");

export function encode(payload: string | Buffer): Buffer {
  const body = Buffer.from(payload);
  if (body.length > 0xffff) throw new Error("adb 数据超长");
  return Buffer.concat([Buffer.from(body.length.toString(16).padStart(4, "0")), body]);
}

async function readString(reader: Reader): Promise<string> {
  const header = (await reader.read(4)).toString("latin1");
  if (!/^[0-9a-fA-F]{4}$/.test(header)) throw new Error("adb 请求格式错误");
  return (await reader.read(parseInt(header, 16))).toString("utf8");
}

class Upstream {
  private constructor(
    readonly socket: net.Socket,
    readonly reader: Reader,
  ) {}

  static async open(port: number): Promise<Upstream> {
    const socket = net.connect({ host: "127.0.0.1", port, allowHalfOpen: true });
    await new Promise<void>((resolve, reject) => {
      socket.once("connect", resolve);
      socket.once("error", reject);
    });
    socket.on("error", () => socket.destroy());
    return new Upstream(socket, new Reader(socket));
  }

  send(request: string): void {
    this.socket.write(encode(request));
  }

  /** 读取 OKAY / FAIL；失败时抛出服务端给出的原因。 */
  async status(): Promise<void> {
    const status = (await this.reader.read(4)).toString("latin1");
    if (status === "OKAY") return;
    if (status === "FAIL") throw new Error(await readString(this.reader));
    throw new Error("adb 服务返回了无法识别的响应");
  }

  string(): Promise<string> {
    return readString(this.reader);
  }

  close(): void {
    this.socket.destroy();
  }
}

export function parseDevices(text: string): AdbDevice[] {
  return text
    .split("\n")
    .map((line) => line.trim().split(/\s+/))
    .filter((parts) => parts.length >= 2)
    .map((parts) => {
      const field = (name: string) => parts.find((item) => item.startsWith(`${name}:`))?.slice(name.length + 1) ?? "";
      return { serial: parts[0]!, state: parts[1]!, model: field("model"), transportId: field("transport_id"), emulator: isEmulator(parts[0]!) };
    });
}

/** 设备列表只保留当前通道允许的行。 */
export function filterDevices(text: string, allowed: (serial: string) => boolean): string {
  return text
    .split("\n")
    .filter((line) => line.trim() && allowed(line.trim().split(/\s+/)[0]!))
    .map((line) => `${line}\n`)
    .join("");
}

export async function listDevices(port = ADB_SERVER_PORT): Promise<AdbDevice[]> {
  const upstream = await Upstream.open(port);
  try {
    upstream.send("host:devices-l");
    await upstream.status();
    return parseDevices(await upstream.string());
  } finally {
    upstream.close();
  }
}

export function findAdb(home = os.homedir()): string | undefined {
  const roots = [process.env.ANDROID_HOME, path.join(home, "Library", "Android", "sdk")];
  const candidates = [...roots.map((root) => (root ? path.join(root, "platform-tools", "adb") : "")), "/opt/homebrew/bin/adb"];
  return candidates.find((file) => file && fs.existsSync(file));
}

/** 本机 adb 服务没在运行时拉起一个。 */
export async function ensureAdbServer(port = ADB_SERVER_PORT): Promise<void> {
  try {
    (await Upstream.open(port)).close();
    return;
  } catch {
    // 尚未启动。
  }
  const adb = findAdb();
  if (!adb) throw new Error("本机没有找到 adb，请安装 Android SDK Platform-Tools");
  await new Promise<void>((resolve, reject) => {
    execFile(adb, ["start-server"], { timeout: 20_000 }, (err) => (err ? reject(new Error(`启动本机 adb 服务失败：${err.message}`)) : resolve()));
  });
}

interface Forward {
  serial: string;
  remote: string;
  hostPort: number;
}

const DEVICE_SPEC = /^(tcp:\d{1,5}|localabstract:[^;\n]+|localreserved:[^;\n]+|localfilesystem:[^;\n]+|jdwp:\d+)$/;

/** adb forward：本机监听交给本机 adb，再经 SSH 反向转发接进虚拟机。 */
export class AdbForwards {
  private readonly entries = new Map<number, Forward>();

  constructor(
    private readonly ports: PortForwarderLike,
    private readonly serverPort = ADB_SERVER_PORT,
  ) {}

  /** 返回虚拟机里实际监听的端口。 */
  async add(serial: string, local: string, remote: string, norebind: boolean): Promise<number> {
    const match = /^tcp:(\d{1,5})$/.exec(local);
    if (!match) throw new Error("adb forward 在虚拟机里只支持 tcp:<端口>");
    if (!DEVICE_SPEC.test(remote)) throw new Error(`不支持的设备端地址：${remote}`);
    const requested = Number(match[1]);
    if (requested && (requested < 1024 || requested > 65535)) throw new Error("adb forward 的端口应在 1024 到 65535 之间");
    if (requested && this.entries.has(requested)) {
      if (norebind) throw new Error("cannot rebind existing socket");
      await this.remove(requested);
    }
    if (requested && this.ports.reverseTarget(requested) != null) throw new Error(`虚拟机端口 ${requested} 已被占用`);

    const upstream = await Upstream.open(this.serverPort);
    let hostPort: number;
    try {
      upstream.send(`host-serial:${serial}:forward:tcp:0;${remote}`);
      await upstream.status();
      await upstream.status();
      hostPort = Number(await upstream.string());
    } finally {
      upstream.close();
    }
    const guestPort = requested || hostPort;
    try {
      if (this.ports.reverseTarget(guestPort) != null) throw new Error(`虚拟机端口 ${guestPort} 已被占用`);
      await this.ports.reverse(guestPort, hostPort);
    } catch (err) {
      await this.killHost(serial, hostPort);
      throw err;
    }
    this.entries.set(guestPort, { serial, remote, hostPort });
    return guestPort;
  }

  /** 只删除本代理建立的映射，不碰用户在本机建立的。 */
  async remove(guestPort: number): Promise<boolean> {
    const entry = this.entries.get(guestPort);
    if (!entry) return false;
    this.entries.delete(guestPort);
    await this.ports.unreverse(guestPort);
    await this.killHost(entry.serial, entry.hostPort);
    return true;
  }

  async removeAll(serial?: string): Promise<void> {
    for (const [guestPort, entry] of [...this.entries]) {
      if (!serial || entry.serial === serial) await this.remove(guestPort);
    }
  }

  list(allowed: (serial: string) => boolean): string {
    return [...this.entries]
      .filter(([, entry]) => allowed(entry.serial))
      .map(([guestPort, entry]) => `${entry.serial} tcp:${guestPort} ${entry.remote}\n`)
      .join("");
  }

  private async killHost(serial: string, hostPort: number): Promise<void> {
    try {
      const upstream = await Upstream.open(this.serverPort);
      try {
        upstream.send(`host-serial:${serial}:killforward:tcp:${hostPort}`);
        await upstream.status();
      } finally {
        upstream.close();
      }
    } catch {
      // 设备已拔出时本机 adb 会自行清理。
    }
  }
}

/** 选定设备后的请求；返回实际发给本机 adb 的内容。 */
export function deviceService(service: string, serial: string, hostPort: AdbContext["hostPort"]): string {
  if (/^shell(,[A-Za-z0-9_=.-]+)*:/.test(service) || /^(exec|abb|abb_exec):/.test(service)) return service;
  if (service === "sync:" || service === "framebuffer:" || service === "track-jdwp" || service === "track-app" || service === "reboot:") return service;
  if (/^(jdwp|tcp):\d+$/.test(service) || /^(local|localabstract|localreserved|localfilesystem):[^\n]+$/.test(service)) return service;
  if (/^(root|unroot|remount):/.test(service)) {
    if (!isEmulator(serial)) throw new Error("真机不允许 adb root / unroot / remount");
    return service;
  }
  if (service === "reverse:list-forward" || service === "reverse:killforward-all" || /^reverse:killforward:tcp:\d+$/.test(service)) return service;
  const reverse = /^reverse:forward:(norebind:)?tcp:(\d+);tcp:(\d+)$/.exec(service);
  if (reverse) {
    // 目标端必须是虚拟机的端口。原样放行会让设备连到本机任意服务。
    const [, norebind = "", devicePort, guestPort] = reverse;
    const mapped = hostPort(Number(guestPort));
    if (mapped == null) throw new Error(`虚拟机端口 ${guestPort} 尚未接到本机。请先在虚拟机里启动该服务，并确认端口映射已开启`);
    return `reverse:forward:${norebind}tcp:${devicePort};tcp:${mapped}`;
  }
  throw new Error(`Cagemate 不允许这个 adb 请求：${service.slice(0, 80)}`);
}

function pipe(client: net.Socket, reader: Reader, upstream: Upstream): void {
  const fromClient = reader.release();
  const fromServer = upstream.reader.release();
  client.once("close", () => upstream.close());
  upstream.socket.once("close", () => client.end());
  if (fromClient.length) upstream.socket.write(fromClient);
  if (fromServer.length) client.write(fromServer);
  client.pipe(upstream.socket);
  upstream.socket.pipe(client);
  if (client.readableEnded) upstream.socket.end();
}

/** 只把服务端的回应送回去；客户端后续发来的数据不转发，避免夹带请求。 */
async function replyOnly(client: net.Socket, port: number, request: string): Promise<void> {
  const upstream = await Upstream.open(port);
  client.once("close", () => upstream.close());
  // adb 客户端读完回应前不会半关闭；半关闭表示它已经退出（例如中断了 wait-for-device）。
  client.once("end", () => client.destroy());
  upstream.send(request);
  const rest = upstream.reader.release();
  if (rest.length) client.write(rest);
  upstream.socket.pipe(client);
}

async function candidates(context: AdbContext, kind: "any" | "usb" | "local"): Promise<AdbDevice[]> {
  const devices = (await listDevices(context.serverPort)).filter((item) => context.allowed(item.serial));
  if (kind === "usb") return devices.filter((item) => isUsb(item.serial));
  if (kind === "local") return devices.filter((item) => !isUsb(item.serial));
  return devices;
}

async function pick(context: AdbContext, kind: "any" | "usb" | "local"): Promise<string> {
  const found = await candidates(context, kind);
  if (found.length === 0) throw new Error("no devices/emulators found");
  if (found.length > 1) throw new Error("more than one device/emulator");
  return found[0]!.serial;
}

async function byTransportId(context: AdbContext, id: string): Promise<string> {
  const found = (await candidates(context, "any")).find((item) => item.transportId === id);
  if (!found) throw new Error("transport id not found");
  return found.serial;
}

/** 解析 host-serial:<序列号>:<命令>。序列号可能含冒号，只按当前可见的序列号匹配。 */
async function splitSerial(context: AdbContext, rest: string): Promise<{ serial: string; command: string }> {
  const found = (await candidates(context, "any"))
    .filter((item) => rest.startsWith(`${item.serial}:`))
    .sort((a, b) => b.serial.length - a.serial.length)[0];
  if (!found) throw new Error("device not found");
  return { serial: found.serial, command: rest.slice(found.serial.length + 1) };
}

function okay(client: net.Socket, payload?: string): void {
  client.end(payload === undefined ? "OKAY" : Buffer.concat([Buffer.from("OKAY"), encode(payload)]));
}

const WAIT_FOR = /^wait-for-(any|usb|local)-(device|recovery|rescue|sideload|bootloader|disconnect)$/;

async function hostCommand(client: net.Socket, context: AdbContext, serial: () => Promise<string>, command: string): Promise<void> {
  if (command === "list-forward") return okay(client, context.forwards.list(context.allowed));
  if (command === "killforward-all") {
    await context.forwards.removeAll();
    client.end("OKAYOKAY");
    return;
  }
  const kill = /^killforward:tcp:(\d+)$/.exec(command);
  if (kill) {
    if (!(await context.forwards.remove(Number(kill[1])))) throw new Error(`listener 'tcp:${kill[1]}' not found`);
    client.end("OKAYOKAY");
    return;
  }
  const forward = /^forward:(norebind:)?([^;]+);([^\n]+)$/.exec(command);
  if (forward) {
    const [, norebind, local, remote] = forward;
    const guestPort = await context.forwards.add(await serial(), local!, remote!, !!norebind);
    client.end(Buffer.concat([Buffer.from("OKAYOKAY"), local === "tcp:0" ? encode(String(guestPort)) : Buffer.alloc(0)]));
    return;
  }
  if (["get-state", "get-serialno", "get-devpath", "features"].includes(command) || WAIT_FOR.test(command)) {
    return replyOnly(client, context.serverPort, `host-serial:${await serial()}:${command}`);
  }
  throw new Error(`Cagemate 不允许这个 adb 请求：${command.slice(0, 80)}`);
}

async function transport(client: net.Socket, reader: Reader, context: AdbContext, serial: string, tport: boolean): Promise<void> {
  const upstream = await Upstream.open(context.serverPort);
  client.once("close", () => upstream.close());
  upstream.send(tport ? `host:tport:serial:${serial}` : `host:transport:${serial}`);
  await upstream.status();
  client.write("OKAY");
  if (tport) client.write(await upstream.reader.read(8));

  const service = await readString(reader);
  const guestPort = /^reverse:forward:(?:norebind:)?tcp:\d+;tcp:(\d+)$/.exec(service)?.[1];
  if (guestPort && context.hostPort(Number(guestPort)) == null) await context.refreshPorts();
  upstream.send(deviceService(service, serial, context.hostPort));
  const status = await upstream.reader.read(4);
  if (status.toString("latin1") !== "OKAY") {
    client.end(Buffer.concat([status, encode(await upstream.string())]));
    upstream.close();
    return;
  }
  client.write(status);
  pipe(client, reader, upstream);
}

async function trackDevices(client: net.Socket, context: AdbContext, request: string): Promise<void> {
  const upstream = await Upstream.open(context.serverPort);
  client.once("close", () => upstream.close());
  client.once("end", () => client.destroy());
  client.resume();
  upstream.send(request);
  await upstream.status();
  client.write("OKAY");
  while (!client.destroyed) {
    client.write(encode(filterDevices(await upstream.string(), context.allowed)));
  }
}

async function serve(client: net.Socket, context: AdbContext): Promise<void> {
  const reader = new Reader(client);
  const request = await readString(reader);
  const blocked = context.blocked();
  if (blocked) {
    if (request === "host:version") return okay(client, ADB_VERSION);
    throw new Error(blocked);
  }
  await context.ensureServer();

  const transportMatch = /^host:(transport|tport)(?::serial)?[:-](.+)$/s.exec(request);
  if (transportMatch) {
    const [, verb, target] = transportMatch;
    const tport = verb === "tport";
    const id = /^transport-id:(\d+)$/.exec(request.slice("host:".length));
    let serial: string;
    if (id) serial = await byTransportId(context, id[1]!);
    else if (target === "any" || target === "usb" || target === "local") serial = await pick(context, target);
    else if (request === `host:transport:${target}` || request === `host:tport:serial:${target}`) {
      serial = target!;
      if (!context.allowed(serial)) throw new Error(`device '${serial}' not found`);
    } else throw new Error("Cagemate 不允许这个 adb 请求");
    return transport(client, reader, context, serial, tport);
  }

  if (request === "host:version") return replyOnly(client, context.serverPort, request);
  if (request === "host:devices" || request === "host:devices-l") {
    const upstream = await Upstream.open(context.serverPort);
    try {
      upstream.send(request);
      await upstream.status();
      return okay(client, filterDevices(await upstream.string(), context.allowed));
    } finally {
      upstream.close();
    }
  }
  if (request === "host:track-devices" || request === "host:track-devices-l") return trackDevices(client, context, request);
  if (request === "host:host-features") {
    const upstream = await Upstream.open(context.serverPort);
    try {
      upstream.send(request);
      await upstream.status();
      // 去掉代理不解析的 protobuf 设备列表等特性，客户端会退回文本格式。
      const features = (await upstream.string()).split(",").filter((item) => !/proto|server_status/.test(item));
      return okay(client, features.join(","));
    } finally {
      upstream.close();
    }
  }

  // 指定序列号等设备上线时，设备可能还不在列表里。
  const waitSerial = /^host-serial:(.+):(wait-for-[a-z-]+)$/.exec(request);
  if (waitSerial && WAIT_FOR.test(waitSerial[2]!) && context.allowed(waitSerial[1]!)) {
    return replyOnly(client, context.serverPort, request);
  }
  const bySerial = /^host-serial:(.+)$/s.exec(request);
  if (bySerial) {
    const { serial, command } = await splitSerial(context, bySerial[1]!);
    return hostCommand(client, context, async () => serial, command);
  }
  const byId = /^host-transport-id:(\d+):(.+)$/s.exec(request);
  if (byId) {
    const serial = await byTransportId(context, byId[1]!);
    return hostCommand(client, context, async () => serial, byId[2]!);
  }
  const generic = /^(host|host-usb|host-local):(.+)$/s.exec(request);
  if (generic) {
    const kind = generic[1] === "host-usb" ? "usb" : generic[1] === "host-local" ? "local" : "any";
    const command = generic[2]!;
    const wait = WAIT_FOR.exec(command);
    // 没指定序列号地等设备上线：只在当前可见范围内等。
    if (wait && wait[2] === "device" && (await candidates(context, kind)).length === 0) {
      client.write("OKAY");
      client.resume();
      while (!client.destroyed && !context.blocked()) {
        if ((await candidates(context, kind)).some((item) => item.state === "device")) {
          client.end("OKAY");
          return;
        }
        await new Promise((resolve) => setTimeout(resolve, 1_000));
      }
      return;
    }
    return hostCommand(client, context, () => pick(context, kind), command);
  }
  throw new Error(`Cagemate 不允许这个 adb 请求：${request.slice(0, 80)}`);
}

export function handleAdb(client: net.Socket, context: AdbContext): void {
  client.on("error", () => client.destroy());
  void serve(client, context).catch((err: Error) => {
    if (client.destroyed || !client.writable) return;
    client.end(Buffer.concat([Buffer.from("FAIL"), encode(err.message.slice(0, 1024))]));
    client.resume();
  });
}
