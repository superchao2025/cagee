// 把界面里的 noVNC（WebSocket）接到虚拟机内只监听本地回环的 VNC 服务。
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import type { IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { WebSocketServer } from "ws";
import { sshArgs } from "../core/vm/ssh";

export function startVncProxy(): Promise<string> {
  const token = randomBytes(24).toString("hex");
  const server = new WebSocketServer({
    host: "127.0.0.1",
    port: 0,
    verifyClient: ({ req }: { req: IncomingMessage }) => req.url === `/${token}`,
  });
  server.on("connection", (socket) => {
    const ssh = spawn("/usr/bin/ssh", sshArgs(["-T", "-o", "BatchMode=yes", "-W", "127.0.0.1:5901"]), {
      stdio: ["pipe", "pipe", "ignore"],
    });
    ssh.stdin.on("error", () => undefined);
    ssh.stdout.on("data", (chunk: Buffer) => socket.send(chunk));
    ssh.once("close", () => socket.close());
    socket.on("message", (data) => ssh.stdin.write(data as Buffer));
    socket.on("close", () => ssh.kill());
    socket.on("error", () => ssh.kill());
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.once("listening", () => resolve(`ws://127.0.0.1:${(server.address() as AddressInfo).port}/${token}`));
  });
}
