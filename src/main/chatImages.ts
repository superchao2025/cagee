// 用 macOS 自带的 sips 把过大或格式不通用的图片转成能随消息发送的 PNG / JPEG。
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import type { ChatImage } from "../core/chats";

const run = promisify(execFile);
const sips = async (...args: string[]): Promise<string> => (await run("/usr/bin/sips", args, { timeout: 30_000 })).stdout;

/** 模型接口对单张图片的像素和体积都有限制。 */
const MAX_PIXELS = 8_000_000;
const MAX_EDGE = 7000;
const MAX_BYTES = 3_500_000;
const ATTEMPTS = 5;
/** 只解码这些位图格式，扩展名对得上但内容是别的东西时不处理。 */
const FORMATS = ["png", "jpeg", "gif", "webp", "heic", "heics", "avif", "bmp", "tiff"];

/** 转不了时返回 undefined。 */
export async function convertImage(data: Buffer, ext: string, maxEdge = MAX_EDGE): Promise<ChatImage | undefined> {
  // 先放进只有本机可见的目录，避免转换途中被虚拟机换掉内容。
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "cagemate-image-"));
  try {
    const source = path.join(dir, `source${ext}`);
    await fs.promises.writeFile(source, data);
    const info = await sips("-g", "pixelWidth", "-g", "pixelHeight", "-g", "hasAlpha", "-g", "format", source);
    const value = (key: string) => new RegExp(`${key}: (\\S+)`).exec(info)?.[1] ?? "";
    const width = Number(value("pixelWidth"));
    const height = Number(value("pixelHeight"));
    if (!width || !height || !FORMATS.includes(value("format"))) return undefined;

    const edge = Math.max(width, height);
    // 按总像素缩放，长截图不至于被压得太窄。
    let target = Math.min(edge, maxEdge, edge * Math.sqrt(MAX_PIXELS / (width * height)));
    let png = value("hasAlpha") === "yes";
    for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
      const format = png ? "png" : "jpeg";
      const output = path.join(dir, `out.${format}`);
      const size = Math.max(1, Math.floor(target));
      await sips(
        "-s", "format", format,
        ...(png ? [] : ["-s", "formatOptions", "85"]),
        ...(size < edge ? ["-Z", String(size)] : []),
        source, "--out", output,
      );
      const result = await fs.promises.readFile(output);
      if (result.length && result.length <= MAX_BYTES) return { mimeType: `image/${format}`, data: result.toString("base64") };
      // 带透明通道的 PNG 太大时先换 JPEG（透明处变白），再缩小尺寸。
      if (png) png = false;
      else target *= 0.7;
    }
    return undefined;
  } catch {
    return undefined;
  } finally {
    await fs.promises.rm(dir, { recursive: true, force: true });
  }
}
