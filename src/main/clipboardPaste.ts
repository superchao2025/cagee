// 把宿主剪贴板里的图片送进虚拟机，供 SSH 里的 CLI 按路径读取。
import fs from "node:fs";
import path from "node:path";
import { clipboard, nativeImage } from "electron";
import { quote, sshExec } from "../core/vm/ssh";
import { hostImagePath, pasteFileName } from "./pastePath";

export { hostImagePath, pasteFileName };

export const GUEST_PASTE_DIR = "/home/cage/.cage/pastes";
const IMAGE_LIMIT = 15_000_000;

function extOf(mime: string): string {
  if (mime === "image/jpeg") return ".jpg";
  if (mime === "image/gif") return ".gif";
  if (mime === "image/webp") return ".webp";
  if (mime === "image/bmp") return ".bmp";
  return ".png";
}

async function clipboardImage(): Promise<{ data: Buffer; ext: string } | undefined> {
  for (const item of await clipboard.read()) {
    const type = item.types.find((value) => value.startsWith("image/"));
    if (!type) continue;
    const blob = await item.getType(type);
    if (!("arrayBuffer" in blob)) continue;
    const data = Buffer.from(await blob.arrayBuffer());
    if (data.length) return { data, ext: extOf(type) };
  }
  const file = hostImagePath(await clipboard.readText());
  if (!file) return undefined;
  return { data: fs.readFileSync(file), ext: path.extname(file).toLowerCase() || ".png" };
}

export async function uploadPasteImage(data: Buffer, ext = ".png"): Promise<string> {
  if (!data.length) throw new Error("图片是空的");
  if (data.length > IMAGE_LIMIT) throw new Error("图片太大，请先缩小后再粘贴");
  const guest = `${GUEST_PASTE_DIR}/${pasteFileName(ext)}`;
  await sshExec(
    [
      `mkdir -p ${quote(GUEST_PASTE_DIR)}`,
      `find ${quote(GUEST_PASTE_DIR)} -type f -mtime +1 -delete`,
      `cat > ${quote(guest)}`,
      `chmod 600 ${quote(guest)}`,
    ].join(" && "),
    { input: data, timeoutMs: 30_000 },
  );
  return guest;
}

/** 剪贴板里有图片时上传到虚拟机并返回路径；没有图片时返回空。 */
export async function pasteClipboardImage(): Promise<string | null> {
  const image = await clipboardImage();
  if (!image) return null;
  if (image.ext !== ".png") {
    const converted = nativeImage.createFromBuffer(image.data);
    if (!converted.isEmpty()) return uploadPasteImage(converted.toPNG(), ".png");
  }
  return uploadPasteImage(image.data, image.ext);
}

export function clipboardText(): Promise<string> {
  return clipboard.readText();
}
