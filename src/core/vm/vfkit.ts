import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import type { Share } from "../checks/runner";
import { paths } from "../paths";
import { LIVE_SHARE_ENV } from "./liveShares";

export const SSH_VSOCK_PORT = 2222;
export const GATE_VSOCK_PORT = 1080;
export const ADB_VSOCK_PORT = 1081;
export const IOS_VSOCK_PORT = 1082;
export const DOCKER_VSOCK_PORT = 1083;
export const BUILD_VSOCK_PORT = 1084;
/** 虚拟机里同号的回环端口经这个通道接到宿主的 MCP 代理。 */
export const MCP_VSOCK_PORT = 1085;

export interface VfkitSpec {
  cpus: number;
  memoryMiB: number;
  disk: string;
  cloudInit: string[];
  shares: Share[];
}

/** 虚拟机参数。注意：故意不添加任何 virtio-net 设备。 */
export function vfkitArgs(spec: VfkitSpec): string[] {
  for (const share of spec.shares) {
    if (share.path.includes(",")) throw new Error(`共享路径不能包含逗号：${share.path}`);
  }
  return [
    "--cpus", String(spec.cpus),
    "--memory", String(spec.memoryMiB),
    "--bootloader", `efi,variable-store=${path.join(paths.vm, "efi-vars")},create`,
    "--device", `virtio-blk,path=${spec.disk}`,
    "--cloud-init", spec.cloudInit.join(","),
    "--device", `virtio-vsock,port=${SSH_VSOCK_PORT},socketURL=${paths.sshSocket},connect`,
    "--device", `virtio-vsock,port=${GATE_VSOCK_PORT},socketURL=${paths.gateSocket},listen`,
    // 设备与 Docker 通道。功能关闭时由宿主代理拒绝，开关无需重启虚拟机。
    "--device", `virtio-vsock,port=${ADB_VSOCK_PORT},socketURL=${paths.adbSocket},listen`,
    "--device", `virtio-vsock,port=${IOS_VSOCK_PORT},socketURL=${paths.iosSocket},listen`,
    "--device", `virtio-vsock,port=${DOCKER_VSOCK_PORT},socketURL=${paths.dockerSocket},listen`,
    "--device", `virtio-vsock,port=${BUILD_VSOCK_PORT},socketURL=${paths.buildSocket},listen`,
    "--device", `virtio-vsock,port=${MCP_VSOCK_PORT},socketURL=${paths.mcpSocket},listen`,
    "--device", `virtio-serial,logFilePath=${path.join(paths.logs, "console.log")}`,
    "--device", "virtio-rng",
    "--device", "virtio-balloon",
    ...spec.shares.flatMap((share) => ["--device", `virtio-fs,sharedDir=${share.path},mountTag=${share.tag}`]),
  ];
}

export function countNics(args: readonly string[]): number {
  return args.filter((arg) => arg.startsWith("virtio-net")).length;
}

const pidFile = () => path.join(paths.run, "vfkit.pid");

function isVfkit(pid: number): Promise<boolean> {
  return new Promise((resolve) => {
    const ps = spawn("/bin/ps", ["-o", "command=", "-p", String(pid)]);
    let out = "";
    ps.stdout.on("data", (chunk: Buffer) => (out += chunk.toString()));
    ps.on("close", () => resolve(out.includes(path.join(paths.bin, "vfkit"))));
  });
}

/** 上次异常退出遗留的虚拟机。 */
export async function killStale(): Promise<void> {
  let pid: number;
  try {
    pid = Number(fs.readFileSync(pidFile(), "utf8"));
  } catch {
    return;
  }
  if (pid > 0 && (await isVfkit(pid))) {
    process.kill(pid, "SIGKILL");
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  fs.rmSync(pidFile(), { force: true });
}

export class VfkitProcess {
  readonly args: string[];
  private child: ChildProcess;
  readonly exited: Promise<number | null>;

  constructor(binary: string, spec: VfkitSpec) {
    this.args = vfkitArgs(spec);
    fs.rmSync(paths.sshSocket, { force: true });
    fs.rmSync(paths.shareSocket, { force: true });
    const log = fs.openSync(path.join(paths.logs, "vfkit.log"), "a", 0o600);
    // 只有带相应补丁的 vfkit 认这个变量，其他版本忽略。
    this.child = spawn(binary, this.args, { stdio: ["ignore", log, log], env: { ...process.env, [LIVE_SHARE_ENV]: paths.shareSocket } });
    fs.closeSync(log);
    fs.writeFileSync(pidFile(), String(this.child.pid ?? ""), { mode: 0o600 });
    this.exited = new Promise((resolve) => {
      this.child.once("exit", (code) => {
        fs.rmSync(pidFile(), { force: true });
        resolve(code);
      });
      this.child.once("error", () => resolve(-1));
    });
  }

  get running(): boolean {
    return this.child.exitCode === null && this.child.signalCode === null;
  }

  async stop(graceful: () => Promise<void>, timeoutMs = 30_000): Promise<void> {
    if (!this.running) return;
    await graceful().catch(() => undefined);
    const done = await Promise.race([
      this.exited.then(() => true),
      new Promise<boolean>((resolve) => setTimeout(() => resolve(false), timeoutMs)),
    ]);
    if (!done) {
      this.child.kill("SIGKILL");
      await this.exited;
    }
  }
}
