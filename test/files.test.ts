import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  duplicateWorkspacePath,
  listWorkspace,
  readWorkspaceFile,
  writeWorkspaceFile,
  relativeWorkspacePath,
  removeWorkspacePath,
  renameWorkspacePath,
} from "../src/core/files";
import { tempDir } from "./helpers";

describe("项目文件", () => {
  it("只列出项目目录内的文件，目录排在前面", () => {
    const root = tempDir("files-");
    fs.mkdirSync(path.join(root, "src"));
    fs.writeFileSync(path.join(root, "readme.md"), "hello");
    fs.writeFileSync(path.join(root, "a.txt"), "a");
    const listing = listWorkspace(root, [root]);
    expect(listing.cwd).toBe(root);
    expect(listing.entries.map((item) => item.name)).toEqual(["src", "a.txt", "readme.md"]);
    expect(listing.entries[0]?.kind).toBe("dir");
  });

  it("拒绝项目目录之外的路径和逃逸软链", () => {
    const root = tempDir("files-");
    const outside = tempDir("out-");
    fs.writeFileSync(path.join(outside, "secret.txt"), "nope");
    fs.symlinkSync(path.join(outside, "secret.txt"), path.join(root, "link.txt"));
    expect(() => listWorkspace(outside, [root])).toThrow(/项目目录/);
    expect(() => readWorkspaceFile(path.join(outside, "secret.txt"), [root])).toThrow(/项目目录/);
    expect(() => readWorkspaceFile(path.join(root, "link.txt"), [root])).toThrow(/项目目录/);
    const listing = listWorkspace(root, [root]);
    expect(listing.entries.find((item) => item.name === "link.txt")?.kind).toBe("other");
  });

  it("读取文本和图片，二进制不按文本返回", () => {
    const root = tempDir("files-");
    fs.writeFileSync(path.join(root, "note.txt"), "Cagemate");
    fs.writeFileSync(path.join(root, "dot.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    fs.writeFileSync(path.join(root, "blob.bin"), Buffer.from([0, 1, 2, 3]));
    expect(readWorkspaceFile(path.join(root, "note.txt"), [root])).toMatchObject({ kind: "text", text: "Cagemate" });
    expect(readWorkspaceFile(path.join(root, "dot.png"), [root]).kind).toBe("image");
    expect(readWorkspaceFile(path.join(root, "blob.bin"), [root]).kind).toBe("binary");
  });

  it("多个项目时先列出根目录", () => {
    const a = tempDir("fa-");
    const b = tempDir("fb-");
    const listing = listWorkspace("", [a, b]);
    expect(listing.roots).toBe(true);
    expect(listing.entries.map((item) => item.path).sort()).toEqual([a, b].sort());
    expect(listWorkspace(a, [a, b]).parent).toBe("");
  });

  it("可以复制、重命名和删除项目内文件，但不能删项目根目录", () => {
    const root = tempDir("files-");
    const file = path.join(root, "note.txt");
    fs.writeFileSync(file, "Cagemate");
    const copied = duplicateWorkspacePath(file, [root]);
    expect(fs.readFileSync(copied, "utf8")).toBe("Cagemate");
    const renamed = renameWorkspacePath(copied, "copy.txt", [root]);
    expect(fs.existsSync(renamed)).toBe(true);
    expect(relativeWorkspacePath(renamed, [root])).toBe("copy.txt");
    removeWorkspacePath(renamed, [root]);
    expect(fs.existsSync(renamed)).toBe(false);
    expect(() => removeWorkspacePath(root, [root])).toThrow(/根目录/);
    expect(() => duplicateWorkspacePath(path.dirname(root), [root])).toThrow(/项目目录/);
  });

  it("可以保存项目内的文本文件，拒绝写到项目外", () => {
    const root = tempDir("files-");
    const outside = tempDir("out-");
    const file = path.join(root, "note.txt");
    fs.writeFileSync(file, "old");
    fs.writeFileSync(path.join(outside, "secret.txt"), "nope");
    expect(writeWorkspaceFile(file, "new", [root])).toMatchObject({ kind: "text", text: "new" });
    expect(fs.readFileSync(file, "utf8")).toBe("new");
    expect(() => writeWorkspaceFile(path.join(outside, "secret.txt"), "hack", [root])).toThrow(/项目目录/);
  });
});
