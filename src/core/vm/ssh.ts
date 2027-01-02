import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { paths, writeFileAtomic } from "../paths";
import { controlMaster } from "./sshMaster";
import { killGroup, spawnSsh } from "./sshGroup";

export function quote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

export async function ensureKey(): Promise<string> {
  if (!fs.existsSync(paths.sshKey)) {
    await new Promise<void>((resolve, reject) => {
      execFile("/usr/bin/ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-C", "Cagemate", "-f", paths.sshKey], (err) =>
        err ? reject(err) : resolve(),
      );
    });
  }
  return fs.readFileSync(`${paths.sshKey}.pub`, "utf8").trim();
}

export function writeSshConfig(): void {
  const q = (value: string) => `"${value}"`;
  writeFileAtomic(
    paths.sshConfig,
    [
      "Host cage",
      "  User cage",
      `  IdentityFile ${q(paths.sshKey)}`,
      "  IdentitiesOnly yes",
      `  ProxyCommand /usr/bin/nc -U ${q(paths.sshSocket)}`,
      "  StrictHostKeyChecking accept-new",
      `  UserKnownHostsFile ${q(path.join(paths.vm, "known_hosts"))}`,
      "  ForwardAgent no",
      "  ForwardX11 no",
      "  ClearAllForwardings yes",
      "  ConnectTimeout 10",
      "  ServerAliveInterval 15",
      "  LogLevel ERROR",
      "",
    ].join("\n"),
  );
}

export function sshArgs(extra: string[] = []): string[] {
  return ["-F", paths.sshConfig, ...extra, "cage"];
}

export interface ExecOptions {
  timeoutMs?: number;
  input?: string | Buffer;
  onOutput?: (chunk: string) => void;
  /** 不用共用连接，单独建立一条。启动阶段和等待 SSH 时使用。 */
  fresh?: boolean;
}

export class SshError extends Error {
  constructor(
    message: string,
    readonly code: number | null,
  ) {
    super(message);
  }
}

type FailureListener = (error: SshError) => void;
let failureListener: FailureListener | undefined;

/** 命令超时或连接失败（退出码 255）时通知守护进程检查通道。 */
export function onSshFailure(listener: FailureListener | undefined): void {
  failureListener = listener;
}

function run(args: string[], options: ExecOptions): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawnSsh(args, { stdio: ["pipe", "pipe", "pipe"] });
    const out: Buffer[] = [];
    let err = "";
    let timedOut = false;
    const timer = options.timeoutMs
      ? setTimeout(() => {
          timedOut = true;
          killGroup(child);
        }, options.timeoutMs)
      : undefined;
    child.stdout!.on("data", (chunk: Buffer) => {
      out.push(chunk);
      options.onOutput?.(chunk.toString());
    });
    child.stderr!.on("data", (chunk: Buffer) => {
      err = (err + chunk.toString()).slice(-4000);
      options.onOutput?.(chunk.toString());
    });
    child.on("error", (error) => {
      if (timer) clearTimeout(timer);
      reject(error);
    });
    child.on("close", (code) => {
      if (timer) clearTimeout(timer);
      if (timedOut) {
        const error = new SshError("虚拟机命令超时", null);
        failureListener?.(error);
        reject(error);
      } else if (code === 0) resolve(Buffer.concat(out).toString("utf8"));
      else {
        const error = new SshError(`虚拟机命令失败（${code}）：${err.trim().slice(-600)}`, code);
        if (code === 255) failureListener?.(error);
        reject(error);
      }
    });
    child.stdin!.on("error", () => undefined);
    child.stdin!.end(options.input ?? "");
  });
}

/** 在虚拟机内执行 shell 命令。默认复用共用连接，不可用时单独连接。 */
export async function sshExec(command: string, options: ExecOptions = {}): Promise<string> {
  const mux = options.fresh ? undefined : await controlMaster.options();
  if (!mux) return run([...sshArgs(["-T", "-o", "BatchMode=yes"]), command], options);
  try {
    const result = await run(["-F", paths.sshConfig, ...mux, "-T", "-o", "BatchMode=yes", "cage", command], options);
    controlMaster.noteSuccess();
    return result;
  } catch (err) {
    if (err instanceof SshError && err.code === null) controlMaster.noteTimeout();
    // 主连接刚断开时命令没有执行，改用独立连接再试一次。超时说明命令可能已在执行，不重试。
    if (err instanceof SshError && err.code === 255 && !controlMaster.alive()) {
      return run([...sshArgs(["-T", "-o", "BatchMode=yes"]), command], options);
    }
    throw err;
  }
}

/** 把一组宿主文件打包传入虚拟机目录。 */
export async function pushFiles(files: { source: string; name: string }[], target: string): Promise<void> {
  const staging = fs.mkdtempSync(path.join(paths.run, "push-"));
  try {
    for (const file of files) fs.copyFileSync(file.source, path.join(staging, file.name));
    const archive = await new Promise<Buffer>((resolve, reject) => {
      execFile(
        "/usr/bin/tar",
        ["-C", staging, "--no-mac-metadata", "--no-xattrs", "-cf", "-", "."],
        { encoding: "buffer", maxBuffer: 64 * 1024 * 1024 },
        (err, stdout) => (err ? reject(err) : resolve(stdout)),
      );
    });
    await sshExec(`rm -rf ${quote(target)} && mkdir -p ${quote(target)} && tar -C ${quote(target)} -xf -`, {
      input: archive,
      timeoutMs: 60_000,
    });
  } finally {
    fs.rmSync(staging, { recursive: true, force: true });
  }
}

export async function waitForSsh(isAlive: () => boolean, timeoutMs = 240_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let last = "";
  while (Date.now() < deadline) {
    if (!isAlive()) throw new Error("虚拟机进程已退出，请查看日志 vfkit.log / console.log");
    try {
      await sshExec("true", { timeoutMs: 10_000, fresh: true });
      return;
    } catch (err) {
      last = (err as Error).message;
    }
    await new Promise((resolve) => setTimeout(resolve, 2_000));
  }
  throw new Error(`等待虚拟机 SSH 超时：${last}`);
}
