import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { vmFiles } from "../src/core/vm/files";
import { vmPathOf, vmUri } from "../src/core/vmPath";

let dir = "";
let files: ReturnType<typeof vmFiles>;

beforeAll(() => {
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "cagemate-vmfiles-")));
  fs.mkdirSync(path.join(dir, "shared", "project"), { recursive: true });
  fs.writeFileSync(path.join(dir, "shared", "project", "keep.txt"), "keep");
  fs.writeFileSync(path.join(dir, "中文 it's.txt"), "你好");
  fs.writeFileSync(path.join(dir, "data.bin"), Buffer.from([1, 0, 2]));
  const mounts = path.join(dir, "mounts");
  fs.writeFileSync(mounts, `root / ext4 rw 0 0\nshare ${path.join(dir, "shared", "project")} virtiofs rw 0 0\n`);
  // 用本机 sh 代替 ssh，脚本和引号处理与虚拟机里一致。
  files = vmFiles(async (command, { input }) => {
    const result = spawnSync("/bin/sh", ["-c", command], { input, encoding: "utf8" });
    if (result.status !== 0) throw new Error(result.stderr);
    return result.stdout;
  }, mounts);
});

afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

describe("虚拟机文件", () => {
  it("路径与根目录互相转换", () => {
    expect(vmPathOf("vm:")).toBe("/");
    expect(vmUri("/")).toBe("vm:");
    expect(vmUri("/etc")).toBe("vm:/etc");
  });

  it("列目录时目录排在前面", async () => {
    const listing = await files.list(vmUri(dir));
    expect(listing.entries[0]).toMatchObject({ name: "shared", kind: "dir", path: vmUri(path.join(dir, "shared")) });
    expect(listing.entries.map((entry) => entry.name)).toContain("中文 it's.txt");
  });

  it("读写文本，二进制不给内容", async () => {
    const file = vmUri(path.join(dir, "中文 it's.txt"));
    expect((await files.read(file)).text).toBe("你好");
    expect((await files.write(file, "改过了\n")).text).toBe("改过了\n");
    expect((await files.read(vmUri(path.join(dir, "data.bin")))).kind).toBe("binary");
  });

  it("复制、改名、删除", async () => {
    const copy = await files.duplicate(vmUri(path.join(dir, "中文 it's.txt")));
    expect(vmPathOf(copy)).toBe(path.join(dir, "中文 it's 副本.txt"));
    const renamed = await files.rename(copy, "b.txt");
    await expect(files.rename(renamed, "data.bin")).rejects.toThrow("已有同名文件");
    await expect(files.rename(renamed, "../b.txt")).rejects.toThrow("名称无效");
    await files.remove(renamed);
    expect(fs.existsSync(path.join(dir, "b.txt"))).toBe(false);
  });

  it("挂载目录和它的上级不能删除或改名", async () => {
    for (const target of ["shared/project", "shared"]) {
      await expect(files.remove(vmUri(path.join(dir, target)))).rejects.toThrow("挂载目录");
    }
    await expect(files.rename(vmUri(path.join(dir, "shared")), "other")).rejects.toThrow("挂载目录");
    await expect(files.remove("vm:")).rejects.toThrow("挂载目录");
    expect(fs.readFileSync(path.join(dir, "shared", "project", "keep.txt"), "utf8")).toBe("keep");
  });

  it("错误信息可读", async () => {
    await expect(files.read(vmUri(path.join(dir, "missing")))).rejects.toThrow("文件不存在");
    await expect(files.read(vmUri(dir))).rejects.toThrow("不是文件");
  });
});
