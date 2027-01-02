// 对话里文件的预览内容。读到的内容登记成一次性的预览地址，网页、PDF 和音视频经它显示。
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { extOf, isImagePath, isMediaPath, isOfficePath } from "../core/chatLinks";
import { IMAGE_LIMIT, TEXT_LIMIT, imageMime, looksBinary, mimeOf, type FileContent } from "../core/files";
import { convertImage } from "./chatImages";

const run = promisify(execFile);
export const PREVIEW_BYTES = 40_000_000;
const KEPT = 6;

export interface ChatPreview {
  content: FileContent;
  /** 网页、PDF、音视频和办公文档的预览地址。 */
  url?: string;
  view?: "html" | "pdf" | "audio" | "video";
}

export interface PreviewSource {
  path: string;
  name: string;
  size: number;
  mtime: number;
  read: (limit: number) => Promise<Buffer>;
}

const EXTRA_MIME: Record<string, string> = { wav: "audio/wav", ogg: "audio/ogg", m4a: "audio/mp4", mov: "video/mp4", m4v: "video/mp4", avif: "image/avif" };
const mime = (name: string) => EXTRA_MIME[extOf(name)] ?? mimeOf(name);

/** 不跟随软链地读本机文件。 */
export async function hostSource(file: string, name = path.basename(file)): Promise<PreviewSource> {
  if ((await fs.promises.realpath(file)) !== file) throw new Error("文件已被替换，无法预览");
  const open = () => fs.promises.open(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  const handle = await open();
  const stat = await handle.stat().finally(() => handle.close());
  if (!stat.isFile()) throw new Error("不是文件");
  return {
    path: file,
    name,
    size: stat.size,
    mtime: stat.mtimeMs,
    read: async (limit) => {
      if ((await fs.promises.realpath(file)) !== file) throw new Error("文件已被替换，无法预览");
      const reader = await open();
      try {
        const buffer = Buffer.alloc(Math.min(limit, (await reader.stat()).size));
        const { bytesRead } = await reader.read(buffer, 0, buffer.length, 0);
        return buffer.subarray(0, bytesRead);
      } finally {
        await reader.close();
      }
    },
  };
}

interface Kept {
  files: Map<string, Buffer>;
  dir?: string;
  temp?: string;
}

/** 虚拟机里的文件一次读回来。 */
export async function guestSource(file: string, name: string, read: (limit: number) => Promise<{ size: number; mtime: number; data: Buffer }>): Promise<PreviewSource> {
  const whole = isImagePath(name) || isMediaPath(name) || isOfficePath(name) || ["html", "htm"].includes(extOf(name));
  const raw = await read(whole ? PREVIEW_BYTES : TEXT_LIMIT);
  return { path: file, name, size: raw.size, mtime: raw.mtime, read: async (limit) => raw.data.subarray(0, limit) };
}

export class PreviewStore {
  private kept = new Map<string, Kept>();

  private keep(entry: Kept, name: string): string {
    const id = randomUUID();
    this.kept.set(id, entry);
    while (this.kept.size > KEPT) {
      const [old, value] = this.kept.entries().next().value!;
      this.kept.delete(old);
      if (value.temp) void fs.promises.rm(value.temp, { recursive: true, force: true });
    }
    return `cagemate-preview://chat/${id}/${encodeURIComponent(name)}`;
  }

  async serve(pathname: string): Promise<{ data: Buffer; mime: string } | undefined> {
    const [, id = "", ...rest] = decodeURIComponent(pathname).split("/");
    const entry = this.kept.get(id);
    const name = rest.join("/");
    if (!entry || !name) return undefined;
    const data = entry.files.get(name);
    if (data) return { data, mime: mime(name) };
    if (!entry.dir) return undefined;
    const file = path.resolve(entry.dir, name);
    if (!file.startsWith(`${entry.dir}${path.sep}`)) return undefined;
    const stat = await fs.promises.lstat(file).catch(() => undefined);
    return stat?.isFile() ? { data: await fs.promises.readFile(file), mime: mime(file) } : undefined;
  }

  /** 用系统的快速查看把办公文档转成网页。 */
  private async office(data: Buffer, ext: string): Promise<string | undefined> {
    const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "cagemate-preview-"));
    try {
      const source = path.join(dir, `doc.${ext}`);
      await fs.promises.writeFile(source, data);
      await run("/usr/bin/qlmanage", ["-p", "-o", dir, source], { timeout: 20_000 }).catch(() => undefined);
      await fs.promises.rm(source, { force: true });
      const out = path.join(dir, `doc.${ext}.qlpreview`);
      const main = (await fs.promises.readdir(out)).find((name) => /^Preview\.(html|pdf)$/.test(name));
      if (main) return this.keep({ files: new Map(), dir: out, temp: dir }, main);
    } catch {
      // 转不了就按普通文件显示。
    }
    await fs.promises.rm(dir, { recursive: true, force: true });
    return undefined;
  }

  async build(source: PreviewSource): Promise<ChatPreview> {
    const { path: file, name, size, mtime } = source;
    const ext = extOf(name);
    const base = { path: file, name, size, mtime, mime: mime(name) };
    const large: ChatPreview = { content: { ...base, kind: "too-large" } };
    const served = (data: Buffer, view: ChatPreview["view"], content: FileContent = { ...base, kind: "binary" }): ChatPreview => ({
      content,
      view,
      url: this.keep({ files: new Map([[name, data]]) }, name),
    });

    if (isImagePath(name)) {
      if (size > PREVIEW_BYTES) return large;
      const data = await source.read(PREVIEW_BYTES);
      const direct = imageMime(name);
      if (direct && size <= IMAGE_LIMIT) return { content: { ...base, kind: "image", mime: direct, dataUrl: `data:${direct};base64,${data.toString("base64")}` } };
      const image = ext === "svg" ? undefined : await convertImage(data, `.${ext}`);
      return image ? { content: { ...base, kind: "image", mime: image.mimeType, dataUrl: `data:${image.mimeType};base64,${image.data}` } } : large;
    }
    if (isMediaPath(name)) {
      if (size > PREVIEW_BYTES) return large;
      const view = ext === "pdf" ? "pdf" : ["mp4", "webm", "mov", "m4v"].includes(ext) ? "video" : "audio";
      return served(await source.read(PREVIEW_BYTES), view);
    }
    if (isOfficePath(name)) {
      if (size > PREVIEW_BYTES) return large;
      const url = await this.office(await source.read(PREVIEW_BYTES), ext);
      if (url) return { content: { ...base, kind: "binary" }, url, view: url.endsWith(".pdf") ? "pdf" : "html" };
    }
    const html = ext === "html" || ext === "htm";
    const data = await source.read(html && size <= PREVIEW_BYTES ? PREVIEW_BYTES : TEXT_LIMIT);
    if (looksBinary(data)) return { content: { ...base, kind: size > TEXT_LIMIT ? "too-large" : "binary" } };
    const content: FileContent = {
      ...base,
      kind: "text",
      mime: "text/plain",
      text: data.subarray(0, TEXT_LIMIT).toString("utf8"),
      ...(size > TEXT_LIMIT ? { truncated: true } : {}),
    };
    return html && size <= PREVIEW_BYTES ? served(data, "html", content) : { content };
  }
}
