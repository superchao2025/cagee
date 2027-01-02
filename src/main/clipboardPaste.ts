// 把宿主剪贴板里的图片、拖入的文件送进虚拟机，供 SSH 里的 CLI 按路径读取。
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { clipboard, nativeImage, type ClipboardItem } from "electron";
import { workspaceFor } from "../core/config";
import { quote, sshExec } from "../core/vm/ssh";
import { clipboardFileUrls, dropFileName, hostFilePath, hostImagePath, isImageFile, pasteFileName, terminalPath } from "./pastePath";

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

async function blobBytes(item: ClipboardItem, type: string): Promise<Buffer | undefined> {
  if (!item.types.includes(type)) return undefined;
  const blob = await item.getType(type);
  if (!("arrayBuffer" in blob)) return undefined;
  const data = Buffer.from(await blob.arrayBuffer());
  return data.length ? data : undefined;
}

function readHostImage(file: string): { data: Buffer; ext: string } | undefined {
  try {
    const data = fs.readFileSync(file);
    if (!data.length) return undefined;
    return { data, ext: path.extname(file).toLowerCase() || ".png" };
  } catch {
    return undefined;
  }
}

function isTiffType(type: string): boolean {
  return type === "image/tiff" || type.includes("TIFF");
}

function isTiff(data: Buffer): boolean {
  return (
    data.length >= 4 &&
    ((data[0] === 0x49 && data[1] === 0x49 && data[2] === 0x2a && data[3] === 0x00) ||
      (data[0] === 0x4d && data[1] === 0x4d && data[2] === 0x00 && data[3] === 0x2a))
  );
}

/** macOS 上的 TIFF 剪贴板数据 nativeImage 解不开，交给系统的 sips 转成 PNG。 */
async function pngFromTiff(data: Buffer): Promise<Buffer> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cagemate-paste-"));
  const src = path.join(dir, "clip.tiff");
  const dest = path.join(dir, "clip.png");
  try {
    fs.writeFileSync(src, data);
    await new Promise<void>((resolve, reject) => {
      execFile("/usr/bin/sips", ["-s", "format", "png", src, "--out", dest], (err) => (err ? reject(err) : resolve()));
    });
    const png = fs.readFileSync(dest);
    if (!png.length) throw new Error("图片转换失败");
    return png;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function clipboardImage(): Promise<{ data: Buffer; ext: string } | undefined> {
  const files: string[] = [];
  let sawOtherFile = false;
  let tiff: Buffer | undefined;
  for (const item of await clipboard.read()) {
    const type = item.types.find((value) => value.startsWith("image/") && !isTiffType(value));
    if (type) {
      const data = await blobBytes(item, type);
      if (data) return { data, ext: extOf(type) };
    }
    if (item.types.includes("text/uri-list")) {
      const list = await blobBytes(item, "text/uri-list");
      for (const line of clipboardFileUrls(list?.toString("utf8") ?? "")) {
        const raw = hostFilePath(line);
        if (!raw) continue;
        if (!isImageFile(raw)) {
          sawOtherFile = true;
          continue;
        }
        const file = hostImagePath(line);
        if (file) files.push(file);
      }
    }
    const tiffType = item.types.find(isTiffType);
    if (tiffType && !tiff) tiff = await blobBytes(item, tiffType);
  }
  for (const file of files) {
    const image = readHostImage(file);
    if (image) return image;
  }
  const textFile = hostImagePath(await clipboard.readText());
  if (textFile) {
    const image = readHostImage(textFile);
    if (image) return image;
  }
  // 微信会同时放上图片文件和 TIFF。文件读不到时用 TIFF。访达复制普通文件时的图标 TIFF 不能当图片。
  if (tiff && !sawOtherFile) return { data: tiff, ext: ".tiff" };
  return undefined;
}

/** 在访达里复制的文件。浏览器的粘贴事件可能只给图标，要直接读系统剪贴板。 */
export async function clipboardFiles(): Promise<string[]> {
  const files = new Set<string>();
  for (const item of await clipboard.read()) {
    const list = await blobBytes(item, "text/uri-list");
    for (const line of clipboardFileUrls(list?.toString("utf8") ?? "")) {
      const file = hostFilePath(line);
      if (file && fs.existsSync(file)) files.add(file);
    }
  }
  return [...files];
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
  if (image.ext === ".tiff" || image.ext === ".tif" || isTiff(image.data)) {
    return uploadPasteImage(await pngFromTiff(image.data), ".png");
  }
  if (image.ext !== ".png") {
    const converted = nativeImage.createFromBuffer(image.data);
    if (!converted.isEmpty()) return uploadPasteImage(converted.toPNG(), ".png");
  }
  return uploadPasteImage(image.data, image.ext);
}

export function clipboardText(): Promise<string> {
  return clipboard.readText();
}
