import fs from "node:fs";
import net from "node:net";
import type { Server as HttpServer } from "node:http";
import type { Gate } from "./gate";
import { readExact } from "./streams";
import type { Dialer, Target } from "./upstream";

const REPLY_OK = 0;
const REPLY_FAILURE = 1;
const REPLY_DENIED = 2;
const REPLY_UNSUPPORTED = 7;

function reply(socket: net.Socket, code: number): void {
  socket.write(Buffer.from([5, code, 0, 1, 0, 0, 0, 0, 0, 0]));
}

async function readRequest(socket: net.Socket): Promise<{ command: number; target: Target }> {
  const [version, count] = await readExact(socket, 2);
  if (version !== 5) throw new Error("只支持 SOCKS5");
  await readExact(socket, count);
  socket.write(Buffer.from([5, 0]));
  const head = await readExact(socket, 4);
  let host: string;
  if (head[3] === 1) {
    host = [...(await readExact(socket, 4))].join(".");
  } else if (head[3] === 3) {
    const length = (await readExact(socket, 1))[0];
    host = (await readExact(socket, length)).toString("ascii");
  } else if (head[3] === 4) {
    const raw = await readExact(socket, 16);
    host = Array.from({ length: 8 }, (_, i) => raw.readUInt16BE(i * 2).toString(16)).join(":");
  } else {
    throw new Error("未知地址类型");
  }
  const port = (await readExact(socket, 2)).readUInt16BE(0);
  return { command: head[1], target: { host, port } };
}

export interface GatewayOptions {
  gate: Gate;
  dialer: () => Dialer;
  probe: HttpServer;
  log?: (message: string) => void;
}

export function handleConnection(socket: net.Socket, options: GatewayOptions): void {
  const { gate, log } = options;
  socket.on("error", () => socket.destroy());
  const handshake = setTimeout(() => socket.destroy(), 15_000);
  void (async () => {
    const { command, target } = await readRequest(socket);
    clearTimeout(handshake);
    if (command !== 1) {
      // UDP ASSOCIATE（3）和 hev 的 UDP-in-TCP（5）一律拒绝。
      gate.countUdp();
      reply(socket, REPLY_UNSUPPORTED);
      socket.end();
      return;
    }
    let verdict = gate.authorize(target);
    // 暂停期间的新连接排队，等复核出结果再决定。
    if (verdict.allow && verdict.route === "upstream" && gate.held(target.host)) {
      await gate.whenReleased(target.host);
      if (socket.destroyed) return;
      verdict = gate.authorize(target);
    }
    if (!verdict.allow) {
      reply(socket, REPLY_DENIED);
      socket.end();
      return;
    }
    if (verdict.route === "probe") {
      if (!gate.track(socket, target.host)) throw new Error("连接数超限");
      reply(socket, REPLY_OK);
      options.probe.emit("connection", socket);
      socket.resume();
      return;
    }
    const epoch = gate.epoch;
    let upstream: net.Socket;
    try {
      upstream = await options.dialer()(target, gate.signal);
    } catch (err) {
      log?.(`连接 ${target.host}:${target.port} 失败：${(err as Error).message}`);
      reply(socket, REPLY_FAILURE);
      socket.end();
      return;
    }
    // 拨号期间门禁可能已经切换，切换后不能再放行。
    if (gate.epoch !== epoch || socket.destroyed || !gate.track(socket, target.host)) {
      upstream.destroy();
      socket.destroy();
      return;
    }
    gate.track(upstream, target.host);
    // 拨号期间该工具可能刚被限制。
    if (!gate.authorize(target).allow) {
      upstream.destroy();
      reply(socket, REPLY_DENIED);
      socket.end();
      return;
    }
    upstream.on("error", () => socket.destroy());
    upstream.on("close", () => socket.destroy());
    socket.on("close", () => upstream.destroy());
    reply(socket, REPLY_OK);
    gate.relay(socket, upstream, target.host);
  })().catch(() => {
    clearTimeout(handshake);
    socket.destroy();
  });
}

/** 在 unix socket 上监听；vfkit 把虚拟机的 vsock 连接转发到这里。 */
export function listenGateway(socketPath: string, options: GatewayOptions): Promise<net.Server> {
  fs.rmSync(socketPath, { force: true });
  const server = net.createServer((socket) => handleConnection(socket, options));
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, () => {
      fs.chmodSync(socketPath, 0o600);
      resolve(server);
    });
  });
}
