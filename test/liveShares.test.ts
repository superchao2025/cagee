import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { LIVE_SHARE_ENV, LiveShares, planShares, shareRequest, supportsLiveShares, type ShareTable } from "../src/core/vm/liveShares";
import { tempDir } from "./helpers";

describe("运行中增减项目目录", () => {
  it("只动有变化的目录", () => {
    expect(planShares(["/a"], ["/a", "/a/sub", "/b"], ["/a", "/b"])).toEqual({ add: ["/b"], remove: [] });
    expect(planShares(["/a"], ["/a/sub"], ["/a/sub"])).toEqual({ add: ["/a/sub"], remove: ["/a"] });
    // 新加的上级目录不打扰里面已挂载的子目录。
    expect(planShares(["/a/sub"], ["/a/sub", "/a"], ["/a"])).toEqual({ add: ["/a"], remove: [] });
  });

  it("先卸后挂，编号不复用", async () => {
    const steps: string[] = [];
    const live = new LiveShares({
      replace: async (table) => steps.push(JSON.stringify(table)),
      exec: async (script) => steps.push(script.includes("umount") ? "unmount" : "mount"),
    });
    await live.apply(["/a"], []);
    await live.apply(["/b"], ["/a"]);
    expect(steps).toEqual(['{"ws0":"/a"}', "mount", "unmount", "{}", '{"ws1":"/b"}', "mount"]);
    expect(live.shares).toEqual([{ tag: "ws1", path: "/b" }]);
  });

  it("通过本机套接字和 vfkit 通信", async () => {
    const dir = fs.mkdtempSync("/tmp/ls-");
    const socket = path.join(dir, "s");
    let table: ShareTable = {};
    const server = http.createServer((req, res) => {
      let body = "";
      req.on("data", (chunk) => (body += chunk));
      req.on("end", () => {
        if (body.includes("bad")) return res.writeHead(400).end("invalid\n");
        if (body) table = JSON.parse(body);
        res.end(JSON.stringify(table));
      });
    });
    await new Promise<void>((resolve) => server.listen(socket, resolve));
    try {
      expect(await shareRequest(socket, { ws0: "/a" })).toEqual({ ws0: "/a" });
      expect(await shareRequest(socket)).toEqual({ ws0: "/a" });
      await expect(shareRequest(socket, { bad: "/b" })).rejects.toThrow("invalid");
    } finally {
      server.close();
      fs.rmSync(dir, { recursive: true });
    }
    const binary = path.join(tempDir(), "vfkit");
    fs.writeFileSync(binary, "plain");
    expect(await supportsLiveShares(binary)).toBe(false);
    fs.writeFileSync(binary, `..${LIVE_SHARE_ENV}..`);
    expect(await supportsLiveShares(binary)).toBe(true);
  });
});
