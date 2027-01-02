// 设备与 Docker 通道的公共部分：unix socket 监听、连接跟踪和路径边界。
import fs from "node:fs";
import net from "node:net";
import path from "node:path";

/** 某一类通道当前打开的连接；功能关闭时整组断开。 */
export class Connections {
  private readonly open = new Set<net.Socket>();

  track(socket: net.Socket): void {
    this.open.add(socket);
    socket.once("close", () => this.open.delete(socket));
  }

  untrack(socket: net.Socket): void {
    this.open.delete(socket);
  }

  destroyAll(): void {
    for (const socket of this.open) socket.destroy();
    this.open.clear();
  }

  get size(): number {
    return this.open.size;
  }
}

export async function listenUnix(server: net.Server, socketPath: string): Promise<void> {
  fs.rmSync(socketPath, { force: true });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, () => {
      fs.chmodSync(socketPath, 0o600);
      resolve();
    });
  });
}

export function contains(parent: string, child: string): boolean {
  const rel = path.relative(parent, child);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

/**
 * 虚拟机给出的宿主路径必须落在已共享的项目目录内，返回解析软链后的真实路径。
 * 虚拟机能在共享目录里随意建软链，所以一律以真实路径判断；不存在的尾部按最近的已存在父目录判断。
 */
export function resolveShared(input: string, roots: readonly string[]): string {
  if (!path.isAbsolute(input) || input.split("/").includes("..") || input.includes("\0")) {
    throw new Error(`路径无效：${input}`);
  }
  let existing = path.normalize(input);
  const rest: string[] = [];
  for (;;) {
    let stat: fs.Stats | undefined;
    try {
      stat = fs.lstatSync(existing);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && code !== "ENOTDIR") throw err;
    }
    if (stat) break;
    rest.unshift(path.basename(existing));
    const parent = path.dirname(existing);
    if (parent === existing) break;
    existing = parent;
  }
  let real: string;
  try {
    real = path.join(fs.realpathSync(existing), ...rest);
  } catch {
    throw new Error(`路径无法解析（可能是悬空软链）：${input}`);
  }
  if (!roots.some((root) => contains(root, real))) throw new Error(`只能使用已共享的项目目录内的路径：${input}`);
  return real;
}

/** 从 socket 顺序读取定长数据，读完后可把剩余数据交还给管道。 */
export class Reader {
  private buffer = Buffer.alloc(0);
  private ended = false;
  private wake: (() => void) | undefined;

  private readonly onData = (chunk: Buffer) => {
    this.buffer = Buffer.concat([this.buffer, chunk]);
    // 对端发得比处理快时先停下，避免缓冲无限增长。
    if (this.buffer.length > 1 << 20) this.socket.pause();
    this.wake?.();
  };
  private readonly onEnd = () => {
    this.ended = true;
    this.wake?.();
  };

  constructor(private readonly socket: net.Socket) {
    socket.on("data", this.onData);
    socket.once("end", this.onEnd);
    socket.once("close", this.onEnd);
  }

  async read(length: number): Promise<Buffer> {
    while (this.buffer.length < length) {
      if (this.ended) throw new Error("连接提前关闭");
      this.socket.resume();
      await new Promise<void>((resolve) => (this.wake = resolve));
      this.wake = undefined;
    }
    const chunk = this.buffer.subarray(0, length);
    this.buffer = this.buffer.subarray(length);
    return chunk;
  }

  /** 停止读取，返回尚未消费的数据；之后由调用方接管 socket。 */
  release(): Buffer {
    this.socket.off("data", this.onData);
    this.socket.off("end", this.onEnd);
    this.socket.off("close", this.onEnd);
    this.socket.pause();
    const rest = this.buffer;
    this.buffer = Buffer.alloc(0);
    return rest;
  }
}
