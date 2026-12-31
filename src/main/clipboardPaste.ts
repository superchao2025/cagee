// 把宿主剪贴板里的图片、拖入的文件送进虚拟机，供 SSH 里的 CLI 按路径读取。
import fs from "node:fs";
import path from "node:path";
import { clipboard, nativeImage } from "electron";
import { workspaceFor } from "../core/config";
import { quote, sshExec } from "../core/vm/ssh";
import { dropFileName, hostImagePath, pasteFileName, terminalPath } from "./pastePath";

export { hostImagePath, pasteFileName };

export const GUEST_PASTE_DIR = "/home/cage/.cage/pastes";
const IMAGE_LIMIT = 15_000_000;
const FILE_LIMIT = 100_000_000;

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

async function writeGuest(name: string, data: Buffer, timeoutMs: number): Promise<string> {
  const guest = `${GUEST_PASTE_DIR}/${name}`;
  await sshExec(
    [
      `mkdir -p ${quote(GUEST_PASTE_DIR)}`,
      `find ${quote(GUEST_PASTE_DIR)} -type f -mtime +1 -delete`,
      `cat > ${quote(guest)}`,
      `chmod 600 ${quote(guest)}`,
    ].join(" && "),
    { input: data, timeoutMs },
  );
  return guest;
}

export async function uploadPasteImage(data: Buffer, ext = ".png"): Promise<string> {
  if (!data.length) throw new Error("图片是空的");
  if (data.length > IMAGE_LIMIT) throw new Error("图片太大，请先缩小后再粘贴");
  return writeGuest(pasteFileName(ext), data, 30_000);
}

/** 返回贴进终端的路径：已共享的直接用原路径，其他文件复制进虚拟机。 */
export async function dropFile(hostPath: string, mounted: string[]): Promise<string> {
  if (!path.isAbsolute(hostPath) || !fs.existsSync(hostPath)) throw new Error("文件不存在");
  const real = fs.realpathSync(hostPath);
  // 路径里的换行等控制字符贴进终端会被当成按键，这种情况改走复制。
  if (!/\p{Cc}/u.test(real) && workspaceFor(real, mounted)) return terminalPath(real);
  const stat = fs.statSync(real);
  if (stat.isDirectory()) throw new Error("不支持拖入项目目录外的文件夹");
  if (!stat.isFile()) throw new Error("只能拖入普通文件");
  if (stat.size > FILE_LIMIT) throw new Error("文件超过 100MB，无法复制到虚拟机");
  const data = await fs.promises.readFile(real);
  return terminalPath(await writeGuest(dropFileName(path.basename(hostPath)), data, 120_000));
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
