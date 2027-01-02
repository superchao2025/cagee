// 运行中增减项目目录：修补版 vfkit 提供一个可随时替换内容的 virtio-fs 设备，
// 每个项目是里面的一个子目录，在虚拟机里再绑定挂载到原来的路径。
import fs from "node:fs";
import http from "node:http";
import type { Share } from "../checks/runner";
import { coveredBy } from "../config";
import { quote } from "./ssh";

/** 与 patches/vfkit/0002-dynamic-shares.patch 一致。 */
export const LIVE_SHARE_TAG = "cageshares";
export const LIVE_SHARE_ENV = "VFKIT_SHARE_SOCKET";
export const LIVE_SHARE_ROOT = "/mnt/cage-shares";

export type ShareTable = Record<string, string>;

/** 启动前就得知道这个 vfkit 支不支持，才能决定项目目录怎么挂。 */
export async function supportsLiveShares(binary: string): Promise<boolean> {
  try {
    return (await fs.promises.readFile(binary)).includes(LIVE_SHARE_ENV);
  } catch {
    return false;
  }
}

export function shareRequest(socketPath: string, table?: ShareTable): Promise<ShareTable> {
  return new Promise((resolve, reject) => {
    const body = table ? JSON.stringify(table) : undefined;
    const req = http.request(
      { socketPath, path: "/shares", method: body ? "PUT" : "GET", timeout: 10_000, headers: body ? { "content-type": "application/json" } : {} },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("error", reject);
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          if (res.statusCode !== 200) return reject(new Error(text.trim() || `vfkit 返回 ${res.statusCode}`));
          try {
            resolve(JSON.parse(text) as ShareTable);
          } catch (err) {
            reject(err);
          }
        });
      },
    );
    req.on("timeout", () => req.destroy(new Error("vfkit 没有响应")));
    req.on("error", reject);
    req.end(body);
  });
}

/**
 * 算出要挂和要卸的目录。listed 是列表里的全部项目，wanted 是其中最外层、确实存在的。
 * 新加的目录包含已挂载的子目录时，子目录的挂载留着，里面的会话不受影响。
 */
export function planShares(mounted: string[], listed: string[], wanted: string[]): { add: string[]; remove: string[] } {
  const remove = mounted.filter((dir) => !listed.includes(dir));
  const kept = mounted.filter((dir) => listed.includes(dir));
  return { add: wanted.filter((dir) => !coveredBy(dir, kept)), remove };
}

export function liveRootScript(): string {
  const root = quote(LIVE_SHARE_ROOT);
  return `sudo mkdir -p ${root} && (mountpoint -q ${root} || sudo mount -t virtiofs ${LIVE_SHARE_TAG} ${root})`;
}

export function bindScript(shares: Share[]): string {
  return [
    "set -e",
    ...shares.map(({ tag, path }) => {
      const source = quote(`${LIVE_SHARE_ROOT}/${tag}`);
      const target = quote(path);
      // 刚加进来的目录偶尔要等一下才看得到。
      return `for i in 1 2 3 4 5 6 7 8 9 10; do [ -d ${source} ] && break; sleep 0.2; done\nsudo mkdir -p ${target}\nsudo mount --bind ${source} ${target}`;
    }),
  ].join("\n");
}

export function unbindScript(shares: Share[]): string {
  // 还有进程占着时先从目录树上摘掉，随后宿主收回共享。
  return ["set -e", ...shares.map(({ path }) => `sudo umount ${quote(path)} 2>/dev/null || sudo umount -l ${quote(path)}`)].join("\n");
}

export interface LiveShareDeps {
  replace: (table: ShareTable) => Promise<unknown>;
  exec: (script: string) => Promise<unknown>;
}

/** 一台运行中的虚拟机上的项目目录。 */
export class LiveShares {
  shares: Share[] = [];
  /** 编号只增不减，虚拟机里缓存的旧目录不会串到新目录上。 */
  private next = 0;

  constructor(private readonly deps: LiveShareDeps) {}

  private table(shares: Share[]): ShareTable {
    return Object.fromEntries(shares.map((share) => [share.tag, share.path]));
  }

  async apply(add: string[], remove: string[]): Promise<void> {
    const gone = this.shares.filter((share) => remove.includes(share.path));
    if (gone.length) {
      await this.deps.exec(unbindScript(gone));
      const kept = this.shares.filter((share) => !gone.includes(share));
      await this.deps.replace(this.table(kept));
      this.shares = kept;
    }
    if (!add.length) return;
    const added = add.map((path) => ({ tag: `ws${this.next++}`, path }));
    const all = [...this.shares, ...added];
    await this.deps.replace(this.table(all));
    await this.deps.exec(bindScript(added));
    this.shares = all;
  }
}
