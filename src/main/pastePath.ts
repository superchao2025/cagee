// 粘贴图片时的路径判断，不依赖 Electron，便于单测。
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const IMAGE_EXT = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp"]);

export function pasteFileName(ext = ".png", now = Date.now()): string {
  const suffix = IMAGE_EXT.has(ext.toLowerCase()) ? ext.toLowerCase() : ".png";
  return `paste-${now}-${randomUUID().slice(0, 8)}${suffix === ".jpeg" ? ".jpg" : suffix}`;
}

/** 剪贴板文本如果是本机图片路径，返回规范化后的绝对路径。 */
export function hostImagePath(text: string): string | undefined {
  let value = text.trim().replace(/^['"]|['"]$/g, "");
  if (!value || value.includes("\n")) return undefined;
  if (value.startsWith("file://")) {
    try {
      value = decodeURIComponent(new URL(value).pathname);
    } catch {
      return undefined;
    }
  }
  if (!path.isAbsolute(value)) return undefined;
  const ext = path.extname(value).toLowerCase();
  if (!IMAGE_EXT.has(ext)) return undefined;
  try {
    const real = fs.realpathSync(value);
    return fs.statSync(real).isFile() ? real : undefined;
  } catch {
    return undefined;
  }
}
