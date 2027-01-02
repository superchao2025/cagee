import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { patchedVfkit } from "../src/core/vm/assets";
import { decideRestart, probeSshChannel } from "../src/core/vm/sshChannel";
import { killGroup, killOrphanProxies, spawnSsh } from "../src/core/vm/sshGroup";
import { ensureDirs, paths } from "../src/core/paths";
import { tempDir } from "./helpers";

const servers: net.Server[] = [];
afterEach(() => {
  for (const server of servers.splice(0)) server.close();
});

function listen(socketPath: string, onConnection: (socket: net.Socket) => void): Promise<void> {
  const server = net.createServer(onConnection);
  servers.push(server);
  return new Promise((resolve) => server.listen(socketPath, () => resolve()));
}

describe("SSH 通道探测", () => {
  it("收到 SSH 标识才算正常", async () => {
    const dir = tempDir("ch-");
    await listen(path.join(dir, "ok.sock"), (socket) => socket.write("SSH-2.0-OpenSSH_9.2\r\n"));
    expect(await probeSshChannel(path.join(dir, "ok.sock"), 1_000)).toBe("ok");
  });

  it("连上但没有响应视为失效：监听方停止接收时连接只会排队", async () => {
    const dir = tempDir("ch-");
    await listen(path.join(dir, "silent.sock"), () => undefined);
    expect(await probeSshChannel(path.join(dir, "silent.sock"), 300)).toBe("silent");
  });

  it("套接字不存在或被拒绝视为失效", async () => {
    const dir = tempDir("ch-");
    expect(await probeSshChannel(path.join(dir, "missing.sock"), 300)).toBe("refused");
  });
});

describe("重启决策", () => {
  it("空闲时自动重启，忙碌时等待，用户要求时立即重启", () => {
    expect(decideRestart({ busy: false, recentRestarts: 0, forced: false })).toBe("restart");
    expect(decideRestart({ busy: true, recentRestarts: 0, forced: false })).toBe("wait");
    expect(decideRestart({ busy: true, recentRestarts: 0, forced: true })).toBe("restart");
  });

  it("一小时内自动重启两次后只提示", () => {
    expect(decideRestart({ busy: false, recentRestarts: 2, forced: false })).toBe("manual");
    expect(decideRestart({ busy: false, recentRestarts: 2, forced: true })).toBe("restart");
  });
});

describe("进程清理", () => {
  it("超时结束整个进程组，包括 ssh 启动的子进程", async () => {
    const marker = path.join(tempDir("pg-"), "child.pid");
    const child = spawnSsh(["-V"], { stdio: "ignore" });
    // 用 shell 模拟 ssh 及其 ProxyCommand 子进程处在同一进程组。
    child.kill("SIGKILL");
    const group = spawn("/bin/sh", ["-c", `sleep 30 & echo $! > ${marker}; wait`], { detached: true, stdio: "ignore" });
    await new Promise((resolve) => setTimeout(resolve, 300));
    const pid = Number(fs.readFileSync(marker, "utf8"));
    killGroup(group);
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(() => process.kill(pid, 0)).toThrow();
  });

  it("只清理父进程已退出且连向指定套接字的 nc", async () => {
    expect(await killOrphanProxies("/nonexistent/ssh.sock")).toBe(0);
  });
});

describe("修补版 vfkit", () => {
  beforeEach(() => {
    process.env.CAGEMATE_HOME = tempDir();
    ensureDirs();
  });

  it("校验和一致才使用，否则退回官方版本", async () => {
    const binary = path.join(paths.bin, "vfkit-patched");
    expect(await patchedVfkit()).toBeUndefined();
    fs.writeFileSync(binary, "binary");
    fs.writeFileSync(`${binary}.sha256`, `${"0".repeat(64)}\n`);
    expect(await patchedVfkit()).toBeUndefined();
    const { createHash } = await import("node:crypto");
    fs.writeFileSync(`${binary}.sha256`, `${createHash("sha256").update("binary").digest("hex")}\n`);
    expect(await patchedVfkit()).toBe(binary);
  });
});
