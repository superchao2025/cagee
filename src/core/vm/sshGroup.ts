// ssh 超时处理：连同 ProxyCommand 启动的 nc 一起结束，不留下孤儿进程。
import { spawn, type ChildProcess, type SpawnOptions } from "node:child_process";

/** 独立进程组启动，超时时才能整组结束。 */
export function spawnSsh(args: string[], options: SpawnOptions = {}): ChildProcess {
  return spawn("/usr/bin/ssh", args, { ...options, detached: true });
}

export function killGroup(child: ChildProcess): void {
  if (!child.pid) return;
  try {
    process.kill(-child.pid, "SIGKILL");
  } catch {
    child.kill("SIGKILL");
  }
}

/** 结束上次遗留的、父进程已退出的 nc（连接到虚拟机 SSH 套接字的那些）。 */
export function killOrphanProxies(socketPath: string): Promise<number> {
  return new Promise((resolve) => {
    const ps = spawn("/bin/ps", ["-axo", "pid=,ppid=,command="]);
    let out = "";
    ps.stdout.on("data", (chunk: Buffer) => (out += chunk.toString()));
    ps.on("error", () => resolve(0));
    ps.on("close", () => {
      let killed = 0;
      for (const line of out.split("\n")) {
        const match = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line);
        if (!match || match[2] !== "1") continue;
        if (!match[3]!.startsWith("/usr/bin/nc -U ") || !match[3]!.includes(socketPath)) continue;
        try {
          process.kill(Number(match[1]), "SIGKILL");
          killed += 1;
        } catch {
          // 进程已经退出。
        }
      }
      resolve(killed);
    });
  });
}
