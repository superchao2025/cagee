import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { describe, expect, it } from "vitest";
import { ChatFiles, imagePreview, type ChatAttachment } from "../src/main/chatFiles";
import { tempDir } from "./helpers";

function setup() {
  const tmp = tempDir();
  const project = tempDir();
  const outside = tempDir();
  const files = new ChatFiles(() => tmp);
  const write = (dir: string, name: string, content = "x") => {
    fs.writeFileSync(path.join(dir, name), content);
    return path.join(dir, name);
  };
  const add = async (file: string) => {
    const attachment = await files.attachPath(file, [project]);
    return files.take([(attachment as Extract<ChatAttachment, { type: "file" }>).id])[0]!;
  };
  return { tmp, project, outside, files, write, add };
}

/** 随机噪点的 PNG，几乎压不小。 */
function noisePng(side: number): Buffer {
  const chunk = (type: string, data: Buffer) => {
    const body = Buffer.concat([Buffer.from(type), data]);
    const out = Buffer.alloc(body.length + 8);
    out.writeUInt32BE(data.length, 0);
    body.copy(out, 4);
    out.writeUInt32BE(zlib.crc32(body), body.length + 4);
    return out;
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(side, 0);
  header.writeUInt32BE(side, 4);
  header.set([8, 2], 8);
  const raw = randomBytes((side * 3 + 1) * side);
  for (let row = 0; row < side; row++) raw[row * (side * 3 + 1)] = 0;
  return Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), chunk("IHDR", header), chunk("IDAT", zlib.deflateSync(raw, { level: 0 })), chunk("IEND", Buffer.alloc(0))]);
}

describe("对话附件", () => {
  it("项目里的文件和文件夹用原路径，其他位置的文件复制到共享临时目录", async () => {
    const { tmp, project, outside, write, add } = setup();
    const inside = write(project, "a.txt");
    expect(await add(inside)).toMatchObject({ name: "a.txt", path: inside, agentPath: inside, size: 1 });
    expect(await add(project)).toMatchObject({ agentPath: project, folder: true });
    const source = write(outside, "b.log", "hello");
    const copied = await add(source);
    expect(copied).toMatchObject({ name: "b.log", path: source, size: 5 });
    expect(copied.agentPath.startsWith(`${tmp}${path.sep}attach-`)).toBe(true);
    expect(fs.readFileSync(copied.agentPath, "utf8")).toBe("hello");
  });

  it("小图片直接随消息发送", async () => {
    const { outside, files, write } = setup();
    expect(await files.attachPath(write(outside, "c.PNG", "png"), [])).toEqual({ type: "image", mimeType: "image/png", data: Buffer.from("png").toString("base64") });
  });

  it("超过 5MB 的图片压缩后随消息发送，解不开的仍按文件发送", async () => {
    const { outside, files, add } = setup();
    const big = noisePng(1400);
    expect(big.length).toBeGreaterThan(5_000_000);
    const pasted = await files.attachData("image.png", big);
    expect(pasted).toMatchObject({ type: "image", mimeType: "image/jpeg" });
    const file = path.join(outside, "big.png");
    fs.writeFileSync(file, big);
    expect(await files.attachPath(file, [])).toMatchObject({ type: "image", mimeType: "image/jpeg" });
    expect(await imagePreview(file)).toMatchObject({ mimeType: "image/jpeg" });
    const broken = path.join(outside, "broken.png");
    fs.writeFileSync(broken, Buffer.alloc(5_000_001));
    expect(await add(broken)).toMatchObject({ name: "broken.png" });
  }, 30_000);

  it("BMP 转成通用格式，大 GIF 按文件发送并带预览，预览不跟随软链", async () => {
    const { outside, files } = setup();
    const source = path.join(outside, "small.png");
    fs.writeFileSync(source, noisePng(16));
    execFileSync("/usr/bin/sips", ["-s", "format", "bmp", source, "--out", path.join(outside, "a.bmp")]);
    expect(await files.attachPath(path.join(outside, "a.bmp"), [])).toMatchObject({ type: "image" });
    execFileSync("/usr/bin/sips", ["-s", "format", "gif", source, "--out", path.join(outside, "a.gif")]);
    const gif = Buffer.concat([fs.readFileSync(path.join(outside, "a.gif")), Buffer.alloc(5_000_001)]);
    expect(await files.attachData("a.gif", gif)).toMatchObject({ type: "file", preview: { mimeType: expect.any(String) } });
    fs.symlinkSync(source, path.join(outside, "link.png"));
    expect(await imagePreview(path.join(outside, "link.png"))).toBeUndefined();
  });

  it("拒绝项目外的文件夹和项目里指向外面的软链", async () => {
    const { project, outside, files, write } = setup();
    await expect(files.attachPath(outside, [project])).rejects.toThrow(/文件夹/);
    fs.symlinkSync(write(outside, "secret"), path.join(project, "notes"));
    await expect(files.attachPath(path.join(project, "notes"), [project])).rejects.toThrow(/项目目录之外/);
  });

  it("剪贴板内容落盘，文件名不能带出目录；不认识的 id 报错", async () => {
    const { tmp, files } = setup();
    const attachment = await files.attachData("../../evil.txt", Buffer.from("data"));
    const [file] = files.take([(attachment as Extract<ChatAttachment, { type: "file" }>).id]);
    expect(file).toMatchObject({ name: "evil.txt", size: 4 });
    expect(path.dirname(path.dirname(file!.agentPath))).toBe(tmp);
    expect(() => files.take(["nope"])).toThrow(/失效/);
  });
});
