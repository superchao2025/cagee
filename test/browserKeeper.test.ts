import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { keeperSyncCommand } from "../src/main/browserKeeper";

function keeper(body: string): unknown {
  const script = `
import importlib.machinery, json, sys
sys.dont_write_bytecode = True
k = importlib.machinery.SourceFileLoader("keeper", ${JSON.stringify(path.resolve("guest/cage-keep-tab"))}).load_module()
def strip(x, y):
    if y >= 40 or (y >= 6 and 42 <= x < 270) or (8 <= y < 30 and 8 <= x < 32):
        return (255, 255, 255)
    return (211, 227, 253)
${body}
`;
  return JSON.parse(execFileSync("python3", ["-c", script], { encoding: "utf8" }));
}

describe("虚拟机浏览器", () => {
  it("只拦截会关掉最后一个标签的点击", () => {
    const result = keeper(`
tab = k.find_tab(strip, 480)
hit = lambda b, x, y: k.closes_tab(b, x, y, tab, 1280)
print(json.dumps([tab, hit(1, 256, 23), hit(2, 150, 20), hit(1, 1262, 20), hit(1, 150, 20), hit(1, 292, 23), hit(1, 256, 70), hit(2, 500, 20)]))
`);
    expect(result).toEqual([[42, 270], true, true, true, false, false, false, false]);
  });

  it("认不出标签栏时不拦截点击", () => {
    const result = keeper(`
tab = k.find_tab(lambda x, y: (255, 255, 255), 480)
print(json.dumps([tab, k.closes_tab(1, 256, 23, tab, 1280)]))
`);
    expect(result).toEqual([null, false]);
  });

  it("开发者工具不算标签", () => {
    const result = keeper(`
print(json.dumps([k.is_tab({"type": "page", "url": "https://a.b"}), k.is_tab({"type": "page", "url": "devtools://devtools/x"}), k.is_tab({"type": "browser_ui", "url": ""})]))
`);
    expect(result).toEqual([true, false, false]);
  });

  it("补装守护脚本的命令语法正确", () => {
    execFileSync("bash", ["-n", "-c", keeperSyncCommand(Buffer.from("x"))]);
  });

  it("noVNC 仍提供原地补拉整帧所需的内部字段", () => {
    const source = fs.readFileSync(path.resolve("node_modules/@novnc/novnc/core/rfb.js"), "utf8");
    for (const name of ["this._rfbConnectionState", "this._sock", "this._fbWidth", "this._fbHeight", "RFB.messages = {", "fbUpdateRequest(sock, incremental, x, y, w, h)"]) {
      expect(source).toContain(name);
    }
    expect(source).toContain('"connected"');
  });
});
