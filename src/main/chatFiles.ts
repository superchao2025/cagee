// 对话附件：小图片直接随消息发送；其他文件让 agent 按路径读取。不依赖 Electron，便于单测。
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { ChatFile } from "../core/chats";
import { workspaceFor } from "../core/config";
import { paths } from "../core/paths";

/** 交给界面预览的附件；文件的实际路径只留在主进程，界面凭 id 引用。 */
export type ChatAttachment =
  | { type: "image"; mimeType: string; data: string }
  | ({ type: "file" } & Pick<ChatFile, "id" | "name" | "size" | "folder">);

const IMAGE_MIME: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
};
/** 超过这个大小的图片当普通文件处理。 */
const INLINE_IMAGE_BYTES = 5_000_000;
const FILE_BYTES = 100_000_000;

export class ChatFiles {
  private files = new Map<string, ChatFile>();

  constructor(private tmp = () => paths.tmp) {}

  /** 虚拟机和 Mac 用同一路径访问的临时目录。 */
  sharedDir(): string {
    fs.mkdirSync(this.tmp(), { recursive: true, mode: 0o700 });
    return fs.realpathSync(this.tmp());
  }

  /** mounted 是虚拟机已挂载的项目目录，里面的文件不用复制。 */
  async attachPath(hostPath: string, mounted: string[]): Promise<ChatAttachment> {
    if (!path.isAbsolute(hostPath) || !fs.existsSync(hostPath)) throw new Error("文件不存在");
    const real = await fs.promises.realpath(hostPath);
    // 虚拟机能在项目里建软链指向本机的任意文件，不能借附件把它复制进去。
    if (mounted.some((root) => hostPath.startsWith(`${root}${path.sep}`)) && !workspaceFor(real, mounted)) {
      throw new Error("这个链接指向项目目录之外，不能作为附件");
    }
    const stat = await fs.promises.stat(real);
    const name = path.basename(hostPath);
    const mimeType = IMAGE_MIME[path.extname(real).toLowerCase()];
    if (mimeType && stat.isFile() && stat.size > 0 && stat.size <= INLINE_IMAGE_BYTES) {
      return { type: "image", mimeType, data: (await fs.promises.readFile(real)).toString("base64") };
    }
    // 路径里的换行等控制字符会打乱给 agent 的路径清单，这种情况改走复制。
    const shared = !/\p{Cc}/u.test(real) && !!workspaceFor(real, mounted);
    if (stat.isDirectory()) {
      if (!shared) throw new Error("项目目录外的文件夹不能作为附件");
      return this.add({ name, path: real, agentPath: real, size: 0, folder: true });
    }
    if (!stat.isFile()) throw new Error("只能添加普通文件");
    if (shared) return this.add({ name, path: real, agentPath: real, size: stat.size });
    if (stat.size > FILE_BYTES) throw new Error(`${name} 超过 100MB，无法复制到虚拟机`);
    const copy = await this.reserve(name);
    // 目标在虚拟机可写的目录里，已经存在（可能是软链）就放弃，不跟随。
    await fs.promises.copyFile(real, copy, fs.constants.COPYFILE_EXCL);
    return this.add({ name, path: real, agentPath: copy, size: stat.size });
  }

  /** 剪贴板里没有本机路径的内容，落到共享临时目录。 */
  async attachData(name: string, data: Buffer): Promise<ChatAttachment> {
    if (!data.length) throw new Error("文件是空的");
    if (data.length > FILE_BYTES) throw new Error("文件超过 100MB，无法复制到虚拟机");
    const copy = await this.reserve(name);
    await fs.promises.writeFile(copy, data, { mode: 0o600, flag: "wx" });
    return this.add({ name: path.basename(copy), path: copy, agentPath: copy, size: data.length });
  }

  take(ids: string[]): ChatFile[] {
    return ids.map((id) => {
      const file = this.files.get(id);
      if (!file) throw new Error("附件已失效，请重新添加");
      return file;
    });
  }

  private add(file: Omit<ChatFile, "id">): ChatAttachment {
    const id = randomUUID();
    this.files.set(id, { id, ...file });
    return { type: "file", id, name: file.name, size: file.size, ...(file.folder ? { folder: true } : {}) };
  }

  /** 每个附件单独一个目录，保留原文件名；随临时目录按天数清理。 */
  private async reserve(name: string): Promise<string> {
    const dir = path.join(this.sharedDir(), `attach-${randomUUID().slice(0, 8)}`);
    await fs.promises.mkdir(dir, { mode: 0o700 });
    const safe = path.basename(name).replace(/\p{Cc}/gu, "_");
    return path.join(dir, safe && safe !== "." && safe !== ".." ? safe : "file");
  }
}
