import type { SessionUpdate } from "@agentclientprotocol/sdk";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { findLinks, labelIsPath, parseHref, pathTarget } from "../src/core/chatLinks";
import { locateFile, locateFiles } from "../src/core/chatLocate";
import { imageRef, mergeUpdate, type ChatItem } from "../src/core/chats";
import { vmFiles } from "../src/core/vm/files";
import { guestSource, hostSource, PreviewStore } from "../src/main/chatPreview";
import { tempDir } from "./helpers";

const shown = (text: string) => findLinks(text).map((hit) => text.slice(hit.start, hit.end));

describe("识别链接", () => {
  it("解析 Markdown 链接目标", () => {
    expect(parseHref("https://a.com/x?y=1")).toEqual({ kind: "web", url: "https://a.com/x?y=1" });
    expect(parseHref("./ARM-GB7.html")).toEqual({ kind: "file", path: "./ARM-GB7.html" });
    expect(parseHref("/Users/me/a b.ts:12:3")).toEqual({ kind: "file", path: "/Users/me/a b.ts", line: 12 });
    expect(parseHref("src/a.ts#L20-L30")).toEqual({ kind: "file", path: "src/a.ts", line: 20 });
    expect(parseHref("a.ts:7")).toEqual({ kind: "file", path: "a.ts", line: 7 });
    expect(parseHref("file:///tmp/%E4%B8%AD.md")).toEqual({ kind: "file", path: "/tmp/中.md" });
    expect(parseHref('<my file.md> "标题"')).toEqual({ kind: "file", path: "my file.md" });
    for (const href of ["#top", "javascript:alert(1)", "mailto:a@b.c", "data:text/html,x"]) expect(parseHref(href)).toBeUndefined();
  });

  it("找出正文里的网址和路径", () => {
    expect(shown("见 https://example.com/a_(b)。以及(https://x.org/y).")).toEqual(["https://example.com/a_(b)", "https://x.org/y"]);
    expect(shown("打开https://example.com/docs查看")).toEqual(["https://example.com/docs"]);
    expect(shown("改了 src/app.ts:42 和 /Users/me/proj/README.md，还有 ./run.sh")).toEqual(["src/app.ts:42", "/Users/me/proj/README.md", "./run.sh"]);
    expect(shown("修改了README.md")).toEqual(["README.md"]);
    expect(shown("版本 1.2.3，and/or，2027/01/02，user@example.com，console.log(x)，/api/users")).toEqual([]);
  });

  it("行内代码里的路径", () => {
    expect(pathTarget("Tidebound/", true)).toEqual({ kind: "file", path: "Tidebound/" });
    expect(pathTarget("server.cjs", true)).toEqual({ kind: "file", path: "server.cjs" });
    expect(pathTarget("node server.cjs", true)).toBeUndefined();
    expect(pathTarget("data.run", true)).toBeUndefined();
    expect(pathTarget("*.ts", true)).toBeUndefined();
  });

  it("区分地址式和名称式的链接", () => {
    const target = { kind: "file", path: "/p/src/a.ts" } as const;
    expect(labelIsPath("`a.ts`", target)).toBe(true);
    expect(labelIsPath("src/a.ts:3", target)).toBe(true);
    expect(labelIsPath("网页版完整排行榜", target)).toBe(false);
  });
});

describe("定位和预览文件", () => {
  let root: string;
  let outside: string;
  beforeEach(() => {
    const base = tempDir();
    root = path.join(base, "proj");
    outside = path.join(base, "secret.txt");
    fs.mkdirSync(path.join(root, "src", "deep"), { recursive: true });
    fs.writeFileSync(path.join(root, "a.csv"), "x,y\n1,2\n");
    fs.writeFileSync(path.join(root, "src", "deep", "Main.kt"), "fun main() {}");
    fs.writeFileSync(outside, "secret");
    fs.symlinkSync(outside, path.join(root, "leak.txt"));
  });

  it("项目内读本机，项目外只问虚拟机", async () => {
    const asked: string[] = [];
    const env = {
      workspaces: [root],
      guest: async (files: string[]) => {
        asked.push(...files);
        return { "/tmp/x.png": "file" as const };
      },
    };
    const found = await locateFiles(root, ["./a.csv", "src", "leak.txt", outside, "/tmp/x.png", "Main.kt"], env, true);
    expect(found["./a.csv"]).toEqual({ path: path.join(root, "a.csv"), shown: path.join(root, "a.csv"), kind: "file" });
    expect(found.src?.kind).toBe("dir");
    expect(found["/tmp/x.png"]?.path).toBe("vm:/tmp/x.png");
    expect(found["Main.kt"]?.path).toBe(path.join(root, "src/deep/Main.kt"));
    expect(found["leak.txt"]).toBeUndefined();
    expect(found[outside]).toBeUndefined();
    expect(asked).toEqual([outside, "/tmp/x.png"]);
    expect((await locateFile(root, "deep/Main.kt", env)).path).toBe(path.join(root, "src/deep/Main.kt"));
    await expect(locateFile(root, "none.md", env)).rejects.toThrow("找不到文件");
    await expect(locateFile(root, "/tmp/x.png", { workspaces: [root] })).rejects.toThrow("虚拟机未启动");
  });

  it("按类型准备预览", async () => {
    const store = new PreviewStore();
    expect((await store.build(await hostSource(path.join(root, "a.csv")))).content.text).toBe("x,y\n1,2\n");
    await expect(hostSource(path.join(root, "leak.txt"))).rejects.toThrow("已被替换");
    fs.writeFileSync(path.join(root, "报 告.pdf"), "%PDF-1.4");
    const pdf = await store.build(await hostSource(path.join(root, "报 告.pdf")));
    expect(pdf.view).toBe("pdf");
    const served = await store.serve(new URL(pdf.url!).pathname);
    expect(served?.mime).toBe("application/pdf");
    expect(served?.data.toString()).toBe("%PDF-1.4");
  });

  it.runIf(process.platform === "darwin")("办公文档转成网页", async () => {
    const doc = path.join(root, "a.docx");
    spawnSync("/usr/bin/textutil", ["-convert", "docx", outside, "-output", doc]);
    const store = new PreviewStore();
    const result = await store.build(await hostSource(doc));
    expect(result.view).toBe("html");
    const url = new URL(result.url!);
    expect((await store.serve(url.pathname))?.data.toString()).toContain("secret");
    expect(await store.serve(url.pathname.replace(/[^/]+$/, "..%2F..%2F..%2Fetc%2Fhosts"))).toBeUndefined();
  });

  it("读取虚拟机里的文件", async () => {
    const guest = vmFiles(async (command, { input }) => spawnSync("/bin/sh", ["-c", command], { input, encoding: "utf8" }).stdout);
    expect(await guest.stat([outside, root, "/no/such"])).toEqual({ [outside]: "file", [root]: "dir" });
    const source = await guestSource(`vm:${outside}`, "secret.txt", (limit) => guest.bytes(`vm:${outside}`, limit));
    expect((await new PreviewStore().build(source)).content.text).toBe("secret");
  });
});

describe("agent 给出的图片", () => {
  const origin = { agent: "claude" } as const;
  const image = { type: "image", mimeType: "image/png", data: "AAAA" } as const;

  it("另存图片，条目里只留引用", () => {
    const items: ChatItem[] = [];
    const kept: string[] = [];
    const keep = (url: string) => (kept.push(url), imageRef(url));
    const ref = imageRef("data:image/png;base64,AAAA");
    mergeUpdate(items, { sessionUpdate: "tool_call", toolCallId: "t", title: "Read", content: [{ type: "content", content: image }] } as SessionUpdate, origin, 1, undefined, keep);
    mergeUpdate(items, { sessionUpdate: "agent_message_chunk", content: image }, origin, 1, undefined, keep);
    expect(kept).toHaveLength(2);
    expect(items[0]).toMatchObject({ content: [{ type: "text", text: "[图片]", image: ref }] });
    expect(items[1]).toMatchObject({ text: expect.stringContaining(`cagemate-image:${ref}`) });
    expect(parseHref(`cagemate-image:${ref}`)).toEqual({ kind: "stored", ref });
  });
});
