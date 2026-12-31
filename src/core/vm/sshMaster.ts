// 控制命令共用一条 SSH 连接：每次检查、轮询都新建连接会不断开关 vsock，放大底层缺陷的触发机会。
import type { ChildProcess } from "node:child_process";
import fs from "node:fs";
import { paths } from "../paths";
import { killGroup, spawnSsh } from "./sshGroup";

const START_TIMEOUT_MS = 10_000;
/** 连续这么多次超时后认为主连接已卡住，丢弃重建。 */
const STALL_LIMIT = 3;

function prefix(): string[] {
  return ["-F", paths.sshConfig, "-o", `ControlPath=${paths.sshControl}`];
}

function run(args: string[], timeoutMs: number): Promise<number | null> {
  return new Promise((resolve) => {
    const child = spawnSsh(args, { stdio: ["ignore", "ignore", "ignore"] });
    const timer = setTimeout(() => {
      killGroup(child);
      resolve(null);
    }, timeoutMs);
    child.on("error", () => {
      clearTimeout(timer);
      resolve(null);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve(code);
    });
  });
}

class ControlMaster {
  private child: ChildProcess | undefined;
  private opening: Promise<boolean> | undefined;
  private stalls = 0;
  private generation = 0;

  /** 经主连接执行命令时附加的参数；主连接不可用时返回 undefined，调用方退回独立连接。 */
  async options(): Promise<string[] | undefined> {
    if (!(await this.ensure())) return undefined;
    return ["-o", `ControlPath=${paths.sshControl}`, "-o", "ControlMaster=no"];
  }

  /** 命令超时：连续多次说明主连接可能卡住。 */
  noteTimeout(): void {
    this.stalls += 1;
    if (this.stalls >= STALL_LIMIT) void this.close();
  }

  noteSuccess(): void {
    this.stalls = 0;
  }

  alive(): boolean {
    return !!this.child && this.child.exitCode === null && this.child.signalCode === null;
  }

  private ensure(): Promise<boolean> {
    if (this.alive()) return Promise.resolve(true);
    this.opening ??= this.open().finally(() => {
      this.opening = undefined;
    });
    return this.opening;
  }

  private async open(): Promise<boolean> {
    const generation = this.generation;
    fs.rmSync(paths.sshControl, { force: true });
    const child = spawnSsh([...prefix(), "-N", "-T", "-o", "BatchMode=yes", "-o", "ControlMaster=yes", "-o", "ControlPersist=no", "cage"], {
      stdio: ["ignore", "ignore", "ignore"],
    });
    this.child = child;
    const started = Date.now();
    while (Date.now() - started < START_TIMEOUT_MS) {
      if (generation !== this.generation) return false;
      if (child.exitCode !== null || child.signalCode !== null) break;
      if ((await run([...prefix(), "-O", "check", "cage"], 2_000)) === 0) return true;
      await new Promise((resolve) => setTimeout(resolve, 150));
    }
    if (this.child === child) await this.close();
    return false;
  }

  /** 关闭主连接。虚拟机停止、地区设置变化后调用，下次命令会重新建立。 */
  async close(): Promise<void> {
    this.generation += 1;
    const child = this.child;
    this.child = undefined;
    this.stalls = 0;
    if (child && child.exitCode === null && child.signalCode === null) {
      await run([...prefix(), "-O", "exit", "cage"], 3_000);
      if (child.exitCode === null && child.signalCode === null) killGroup(child);
    }
    fs.rmSync(paths.sshControl, { force: true });
  }
}

export const controlMaster = new ControlMaster();
