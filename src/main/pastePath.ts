// 粘贴图片、拖入文件时的路径判断，不依赖 Electron，便于单测。
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { quote } from "../core/vm/ssh";

const IMAGE_EXT = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp"]);
/** 文件系统按字节限制文件名长度，这里给时间戳前缀留出余量。 */
const NAME_BYTES = 160;
const EXT_BYTES = 32;

export function pasteFileName(ext = ".png", now = Date.now()): string {
  const suffix = IMAGE_EXT.has(ext.toLowerCase()) ? ext.toLowerCase() : ".png";
  return `paste-${now}-${randomUUID().slice(0, 8)}${suffix === ".jpeg" ? ".jpg" : suffix}`;
}

function clipBytes(text: string, limit: number): string {
  let result = "";
  let used = 0;
  for (const char of text) {
    used += Buffer.byteLength(char);
    if (used > limit) break;
    result += char;
  }
  return result;
}

/** 拖入文件在虚拟机里的名字：保留原名便于辨认，去掉需要转义的字符。 */
export function dropFileName(name: string, now = Date.now()): string {
  const clean = path.basename(name).normalize("NFC").replace(/[^\p{L}\p{M}\p{N}._-]+/gu, "_");
  const found = path.extname(clean);
  const ext = Buffer.byteLength(found) <= EXT_BYTES ? found : "";
  const stem = clipBytes(clean.slice(0, clean.length - ext.length), NAME_BYTES - Buffer.byteLength(ext));
  return `drop-${now}-${randomUUID().slice(0, 8)}-${stem}${ext}`;
}

/** 贴进终端的路径：含空格或特殊字符时加引号。 */
export function terminalPath(file: string): string {
  return /^[\p{L}\p{M}\p{N}_\-./+=:,@%]+$/u.test(file) ? file : quote(file);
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
