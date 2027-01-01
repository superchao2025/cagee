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

/** 把 file URL 或绝对路径收成本机路径；不是路径时返回空。 */
export function hostFilePath(text: string): string | undefined {
  let value = text.trim().replace(/^['"]|['"]$/g, "");
  if (!value || value.includes("\n")) return undefined;
  if (value.startsWith("file://")) {
    try {
      value = decodeURIComponent(new URL(value).pathname);
    } catch {
      return undefined;
    }
  }
  return path.isAbsolute(value) ? value : undefined;
}

/** `text/uri-list` 里的每一行路径。注释和空行丢掉。 */
export function clipboardFileUrls(text: string): string[] {
  return text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith("#"));
}

export function isImageFile(file: string): boolean {
  return IMAGE_EXT.has(path.extname(file).toLowerCase());
}

/** 剪贴板文本如果是本机图片路径，返回规范化后的绝对路径。 */
export function hostImagePath(text: string): string | undefined {
  const value = hostFilePath(text);
  if (!value || !isImageFile(value)) return undefined;
  try {
    const real = fs.realpathSync(value);
    return fs.statSync(real).isFile() ? real : undefined;
  } catch {
    return undefined;
  }
}
