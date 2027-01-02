import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { ChatFiles, type ChatAttachment } from "../src/main/chatFiles";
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
