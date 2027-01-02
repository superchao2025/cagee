import { execFile } from "node:child_process";
import dns from "node:dns";
import net from "node:net";
import os from "node:os";
import { parseProxyUrl, type UpstreamConfig } from "../config";
import { isFakeIp, isPublicIPv4, isPublicName } from "./policy";
import { readExact, readUntil } from "./streams";

export interface Target {
  host: string;
  port: number;
}

export type Dialer = (target: Target, signal?: AbortSignal) => Promise<net.Socket>;

export class PolicyError extends Error {}

const CONNECT_TIMEOUT_MS = 20_000;
const DNS_TIMEOUT_MS = 8_000;

export function hostAddresses(): Set<string> {
  const out = new Set<string>();
  for (const list of Object.values(os.networkInterfaces())) {
    for (const item of list ?? []) out.add(item.address);
  }
  return out;
}

function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(message)), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

export type Resolver = (host: string) => Promise<string[]>;

export const systemResolver: Resolver = async (host) => {
  const result = await dns.promises.lookup(host, { all: true, family: 4 });
  return result.map((item) => item.address);
};

function rawConnect(host: string, port: number, localAddress: string | undefined, signal?: AbortSignal): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    // 调用方超时也走取消信号，保留它给出的原因。
    const aborted = () => (signal?.reason instanceof Error && signal.reason.name === "Error" ? signal.reason : new Error("已取消"));
    if (signal?.aborted) {
      reject(aborted());
      return;
    }
    const socket = net.connect({ host, port, localAddress, family: net.isIPv6(host) ? 6 : 4 });
    const fail = (err: Error) => {
      cleanup();
      socket.destroy();
      reject(err);
    };
    const onAbort = () => fail(aborted());
    const timer = setTimeout(() => fail(new Error("连接超时")), CONNECT_TIMEOUT_MS);
    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      socket.off("error", fail);
    };
    signal?.addEventListener("abort", onAbort);
    socket.once("error", fail);
    socket.once("connect", () => {
      cleanup();
      socket.setNoDelay(true);
      resolve(socket);
    });
  });
}

/** 域名目标的本地解析预检：解析到本机或内网地址的一律拒绝。 */
async function checkResolved(host: string, resolve: Resolver, required: boolean): Promise<string[]> {
  let addresses: string[];
  const lookup = () => withTimeout(resolve(host), DNS_TIMEOUT_MS, "DNS 解析超时");
  try {
    // 本机 DNS 偶发卡住时，重发一次通常立刻返回。
    addresses = await lookup().catch(lookup);
  } catch (err) {
    if (required) throw err;
    return [];
  }
  const own = hostAddresses();
  for (const address of addresses) {
    if (!isFakeIp(address) && (!isPublicIPv4(address) || own.has(address))) {
      throw new PolicyError(`${host} 解析到本机或内网地址`);
    }
  }
  return addresses;
}

function checkTarget(target: Target): "ip" | "name" {
  if (net.isIPv4(target.host)) {
    if (!isPublicIPv4(target.host) || hostAddresses().has(target.host)) throw new PolicyError("目标不是公网地址");
    return "ip";
  }
  if (!isPublicName(target.host)) throw new PolicyError("目标不是公网域名");
  return "name";
}

export function systemDialer(bindAddress?: string, resolve: Resolver = systemResolver): Dialer {
  return async (target, signal) => {
    const kind = checkTarget(target);
    if (bindAddress && !hostAddresses().has(bindAddress)) {
      // 指定的 VPN 网卡已掉线：直接失败，绝不换网卡。
      throw new Error(`绑定的网卡地址 ${bindAddress} 不存在`);
    }
    const addresses = kind === "ip" ? [target.host] : await checkResolved(target.host, resolve, true);
    if (addresses.length === 0) throw new Error(`无法解析 ${target.host}`);
    let last: unknown;
    for (const address of addresses.slice(0, 3)) {
      try {
        return await rawConnect(address, target.port, bindAddress, signal);
      } catch (err) {
        last = err;
      }
    }
    throw last;
  };
}

function socksAddress(host: string): Buffer {
  if (net.isIPv4(host)) return Buffer.from([1, ...host.split(".").map(Number)]);
  const name = Buffer.from(host, "ascii");
  return Buffer.concat([Buffer.from([3, name.length]), name]);
}

async function socks5Connect(socket: net.Socket, target: Target, username?: string, password?: string): Promise<void> {
  socket.write(username ? Buffer.from([5, 2, 0, 2]) : Buffer.from([5, 1, 0]));
  const [version, method] = await readExact(socket, 2);
  if (version !== 5) throw new Error("上游不是 SOCKS5 代理");
  if (method === 2) {
    const user = Buffer.from(username ?? "");
    const pass = Buffer.from(password ?? "");
    socket.write(Buffer.concat([Buffer.from([1, user.length]), user, Buffer.from([pass.length]), pass]));
    const reply = await readExact(socket, 2);
    if (reply[1] !== 0) throw new Error("代理认证失败");
  } else if (method !== 0) {
    throw new Error("代理不接受可用的认证方式");
  }
  const port = Buffer.alloc(2);
  port.writeUInt16BE(target.port);
  socket.write(Buffer.concat([Buffer.from([5, 1, 0]), socksAddress(target.host), port]));
  const head = await readExact(socket, 4);
  if (head[1] !== 0) throw new Error(`代理拒绝连接（代码 ${head[1]}）`);
  const length = head[3] === 1 ? 4 : head[3] === 4 ? 16 : (await readExact(socket, 1))[0];
  await readExact(socket, length + 2);
}

async function httpConnect(socket: net.Socket, target: Target, username?: string, password?: string): Promise<void> {
  const authority = `${target.host}:${target.port}`;
  const auth = username
    ? `Proxy-Authorization: Basic ${Buffer.from(`${username}:${password ?? ""}`).toString("base64")}\r\n`
    : "";
  socket.write(`CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\n${auth}\r\n`);
  const head = (await readUntil(socket, "\r\n\r\n")).toString("latin1");
  const status = head.split("\r\n")[0];
  if (!/^HTTP\/1\.[01] 200\b/.test(status)) throw new Error(`代理拒绝连接（${status.slice(0, 80)}）`);
}

export function proxyDialer(url: string, resolve: Resolver = systemResolver): Dialer {
  const proxy = parseProxyUrl(url);
  return async (target, signal) => {
    if (checkTarget(target) === "name") await checkResolved(target.host, resolve, false);
    const socket = await rawConnect(proxy.host, proxy.port, undefined, signal);
    const onAbort = () => socket.destroy();
    signal?.addEventListener("abort", onAbort);
    try {
      const handshake =
        proxy.protocol === "socks5"
          ? socks5Connect(socket, target, proxy.username, proxy.password)
          : httpConnect(socket, target, proxy.username, proxy.password);
      await withTimeout(handshake, CONNECT_TIMEOUT_MS, "代理握手超时");
      return socket;
    } catch (err) {
      socket.destroy();
      throw err;
    } finally {
      signal?.removeEventListener("abort", onAbort);
    }
  };
}

/** 网关规则可能让新连接排队等复核，留出比暂停上限更长的时间。 */
const GATEWAY_TIMEOUT_MS = 70_000;

/** 宿主自己的出站请求走检查网关的 SOCKS5，和虚拟机一样受门禁、上游和内网规则约束。 */
export function gatewayDialer(socketPath: string): Dialer {
  return async (target, signal) => {
    checkTarget(target);
    const socket = net.connect(socketPath);
    const onAbort = () => socket.destroy(new Error("已取消"));
    signal?.addEventListener("abort", onAbort);
    try {
      const handshake = new Promise<void>((resolve, reject) => {
        socket.once("error", reject);
        socket.once("connect", () => {
          socks5Connect(socket, target).then(resolve, reject);
        });
      });
      await withTimeout(handshake, GATEWAY_TIMEOUT_MS, "连接检查网关超时");
      return socket;
    } catch (err) {
      socket.destroy();
      const message = (err as Error).message;
      if (message.includes("代码 2")) throw new Error("检查网关拒绝连接，请确认网络已放行");
      if (message.includes("代码 1")) throw new Error(`无法连接 ${target.host}`);
      throw err;
    } finally {
      signal?.removeEventListener("abort", onAbort);
    }
  };
}

/** 解析 `scutil --proxy`，返回可用的系统代理地址。 */
export function parseScutilProxy(text: string): string {
  const value = (key: string) => new RegExp(`^\\s*${key}\\s*:\\s*(\\S+)`, "m").exec(text)?.[1];
  if (value("SOCKSEnable") === "1" && value("SOCKSProxy") && value("SOCKSPort")) {
    return `socks5://${value("SOCKSProxy")}:${value("SOCKSPort")}`;
  }
  for (const kind of ["HTTPS", "HTTP"]) {
    if (value(`${kind}Enable`) === "1" && value(`${kind}Proxy`) && value(`${kind}Port`)) {
      return `http://${value(`${kind}Proxy`)}:${value(`${kind}Port`)}`;
    }
  }
  if (value("ProxyAutoConfigEnable") === "1") throw new Error("系统代理是 PAC 自动配置，请改用 proxy 模式填写代理地址");
  throw new Error("系统没有启用代理");
}

export function readSystemProxy(): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile("/usr/sbin/scutil", ["--proxy"], { timeout: 5_000 }, (err, stdout) => {
      if (err) reject(err);
      else {
        try {
          resolve(parseScutilProxy(stdout));
        } catch (parseError) {
          reject(parseError);
        }
      }
    });
  });
}

/** 按配置构造上游拨号器。任何失败都不会回退直连。 */
export function createDialer(upstream: UpstreamConfig): Dialer {
  switch (upstream.mode) {
    case "system":
      return systemDialer(upstream.bindAddress);
    case "proxy":
      return proxyDialer(upstream.url);
    case "system-proxy":
      return async (target, signal) => proxyDialer(await readSystemProxy())(target, signal);
  }
}
