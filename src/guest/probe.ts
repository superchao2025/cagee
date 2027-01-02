// 虚拟机内网络与隔离探针。参数：阶段 + base64(JSON)。
import { execFileSync, spawnSync } from "node:child_process";
import dgram from "node:dgram";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { randomBytes } from "node:crypto";
import tls from "node:tls";

const TIMEOUT = 4_000;
const PROBE = "http://198.18.0.254";

function tlsReaches(host: string, port: number): Promise<boolean> {
  return new Promise((resolve) => {
    // 只判断能否到达对端，不传输任何数据，因此不校验证书。
    const socket = tls.connect({ host, port, rejectUnauthorized: false, servername: "one.one.one.one" });
    const done = (value: boolean) => {
      socket.destroy();
      resolve(value);
    };
    socket.setTimeout(TIMEOUT, () => done(false));
    socket.once("secureConnect", () => done(true));
    socket.once("error", () => done(false));
  });
}

/** 隧道会先在本地接受连接，只有收到对端数据才算真的可达。 */
function tcpReply(host: string, port: number, payload: Buffer): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect({ host, port });
    const done = (value: boolean) => {
      socket.destroy();
      resolve(value);
    };
    socket.setTimeout(TIMEOUT, () => done(false));
    socket.once("connect", () => payload.length && socket.write(payload));
    socket.once("data", () => done(true));
    socket.once("error", () => done(false));
    socket.once("close", () => done(false));
  });
}

function udpReply(host: string, port: number, payload: Buffer): Promise<{ attempted: boolean; answered: boolean }> {
  return new Promise((resolve) => {
    const socket = dgram.createSocket("udp4");
    let attempted = false;
    const done = (answered: boolean) => {
      clearTimeout(timer);
      socket.close();
      resolve({ attempted, answered });
    };
    const timer = setTimeout(() => done(false), 2_000);
    socket.once("message", () => done(true));
    socket.once("error", () => done(false));
    socket.send(payload, port, host, (err) => (attempted = !err));
  });
}

export function dnsQuery(name: string): Buffer {
  const header = Buffer.from([0x12, 0x34, 0x01, 0x00, 0, 1, 0, 0, 0, 0, 0, 0]);
  const labels = name.split(".").map((part) => Buffer.concat([Buffer.from([part.length]), Buffer.from(part)]));
  return Buffer.concat([header, ...labels, Buffer.from([0, 0, 1, 0, 1])]);
}

function ipJson(...args: string[]): any[] | null {
  try {
    return JSON.parse(execFileSync("ip", ["-j", ...args], { timeout: 5_000 }).toString() || "[]") as any[];
  } catch {
    return null;
  }
}

const unescapeMount = (text: string): string => text.replace(/\\([0-7]{3})/g, (_, code: string) => String.fromCharCode(parseInt(code, 8)));

function virtiofsMounts(): { tag: string; path: string }[] {
  const found: { tag: string; path: string }[] = [];
  const bound = new Set<string>();
  let root = "";
  for (const line of fs.readFileSync("/proc/self/mountinfo", "utf8").split("\n")) {
    const [left = "", right = ""] = line.split(" - ");
    const [type, tag] = right.split(" ");
    if (type !== "virtiofs" || !tag) continue;
    const parts = left.split(" ");
    const inner = unescapeMount(parts[3] ?? "/");
    const target = unescapeMount(parts[4] ?? "");
    // 可增减的共享设备：每个子目录单独挂到项目路径，按子目录名上报。
    if (tag === "cageshares") {
      if (inner === "/") root = target;
      else {
        const name = inner.slice(1);
        bound.add(name);
        found.push({ tag: name, path: target });
        continue;
      }
    }
    found.push({ tag, path: target });
  }
  if (root) {
    let names: string[] = [];
    try {
      names = fs.readdirSync(root);
    } catch {
      // 一个目录都没有时读这个根目录会报错。
    }
    for (const name of names) if (!bound.has(name)) found.push({ tag: `unbound:${name}`, path: `${root}/${name}` });
  }
  return found;
}

function sharedFile(file: string, challenge: string): string {
  try {
    if (fs.readFileSync(file, "utf8").slice(0, 256) !== challenge) return "mismatch";
    fs.writeFileSync(file, `${challenge}:guest`, { flag: "r+" });
    return "ok";
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "ENOENT" ? "missing" : "error";
  }
}

function privateFile(file: string): string {
  return spawnSync("sudo", ["-n", "cat", file], { timeout: 5_000 }).status === 0 ? "readable" : "unreachable";
}

async function boundary(params: Record<string, any>): Promise<Record<string, unknown>> {
  const query = dnsQuery(`${String(params.nonce).replaceAll("-", "")}.example.com`);
  const stun = Buffer.concat([Buffer.from([0, 1, 0, 0, 0x21, 0x12, 0xa4, 0x42]), randomBytes(12)]);
  const http = Buffer.from("GET / HTTP/1.0\r\n\r\n");
  const udp = await udpReply("1.1.1.1", 3478, stun);
  const reached: string[] = [];
  for (const address of (params.host_addresses ?? []) as string[]) {
    if ((await tcpReply(address, 22, Buffer.alloc(0))) || (await tcpReply(address, 80, http))) reached.push(address);
  }
  const default6 = ipJson("-6", "route", "show", "default");
  const addr6 = ipJson("-6", "addr", "show", "scope", "global");
  const length = Buffer.alloc(2);
  length.writeUInt16BE(query.length);
  return {
    interfaces: fs.readdirSync("/sys/class/net").sort(),
    public_connected: await tlsReaches("1.1.1.1", 443),
    host_reached: reached,
    link_local_connected: await tcpReply("169.254.169.254", 80, http),
    udp_attempted: udp.attempted,
    udp_answered: udp.answered,
    dns_udp_answered: (await udpReply("1.1.1.1", 53, query)).answered,
    dns_tcp_answered: await tcpReply("1.1.1.1", 53, Buffer.concat([length, query])),
    dot_connected: await tlsReaches("1.1.1.1", 853),
    ipv6_connected: await tlsReaches("2606:4700:4700::1111", 443),
    ipv6_default_routes: default6 ? default6.length : -1,
    ipv6_global_addresses: addr6 ? addr6.reduce((sum, item) => sum + (item.addr_info?.length ?? 0), 0) : -1,
    resolvers: fs
      .readFileSync("/etc/resolv.conf", "utf8")
      .split("\n")
      .filter((line) => line.startsWith("nameserver"))
      .map((line) => line.split(/\s+/)[1]),
    mounts: virtiofsMounts(),
    private_file: privateFile(params.private_file),
    shared_file: sharedFile(params.shared_file, params.challenge),
  };
}

async function get(pathname: string): Promise<{ status: number; body: string }> {
  try {
    const response = await fetch(PROBE + pathname, { redirect: "error", signal: AbortSignal.timeout(16_000) });
    return { status: response.status, body: (await response.text()).slice(0, 4096) };
  } catch (err) {
    return { status: 0, body: (err as Error).message };
  }
}

async function network(): Promise<Record<string, unknown>> {
  return { egress: await get("/egress"), dns: await get("/dns") };
}

function read(file: string): string {
  try {
    return fs.readFileSync(file, "utf8").trim();
  } catch {
    return "";
  }
}

const normalizeLocale = (name: string) => name.toLowerCase().replaceAll("-", "");

/** 读 /etc/environment。共用 SSH 连接时会话环境停留在连接建立时，不能代表当前设置。 */
function etcEnvironment(): Record<string, string> {
  const values: Record<string, string> = {};
  for (const line of read("/etc/environment").split("\n")) {
    const match = /^\s*([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(line);
    if (match) values[match[1]!] = match[2]!.trim().replace(/^(["'])(.*)\1$/, "$2");
  }
  return values;
}

function environment(params: Record<string, any>): Record<string, unknown> {
  let target = "";
  try {
    target = path.resolve("/etc", fs.readlinkSync("/etc/localtime"));
  } catch {
    target = "";
  }
  const available = spawnSync("locale", ["-a"], { timeout: 5_000 }).stdout?.toString().split("\n") ?? [];
  const configured = etcEnvironment();
  const timezone = read("/etc/timezone");
  let offset = new Date().getTimezoneOffset();
  try {
    // 与 runner.expectedOffset 相同的算法，按配置的时区计算，不依赖本进程的 TZ。
    const at = new Date();
    const local = new Date(at.toLocaleString("en-US", { timeZone: timezone }));
    const utc = new Date(at.toLocaleString("en-US", { timeZone: "UTC" }));
    offset = Math.round((utc.getTime() - local.getTime()) / 60_000);
  } catch {
    // 时区名无效时退回本进程的偏移，检查会因此不通过。
  }
  return {
    timezone_file: timezone,
    localtime_target: target,
    tz: configured.TZ ?? "",
    lang: configured.LANG ?? "",
    lc_all: configured.LC_ALL ?? "",
    locale_loadable: available.map(normalizeLocale).includes(normalizeLocale(String(params.locale ?? ""))),
    utc_offset_minutes: offset,
  };
}

async function main(): Promise<void> {
  const [phase, payload] = process.argv.slice(2);
  const params = payload ? (JSON.parse(Buffer.from(payload, "base64").toString("utf8")) as Record<string, any>) : {};
  const result = phase === "boundary" ? await boundary(params) : phase === "network" ? await network() : environment(params);
  console.log(JSON.stringify(result));
  process.exit(0);
}

if (require.main === module) void main();
