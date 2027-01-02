import fs from "node:fs";
import os from "node:os";
import { describe, expect, it } from "vitest";
import { GENERAL_AGENT_DIR } from "../src/core/quickActions";
import { shellDirectory, type ShellRoots } from "../src/main/shells";
import { tempDir } from "./helpers";

const project = fs.realpathSync(tempDir());
const roots: ShellRoots = { workspaces: [project], mounted: [project], vmRunning: true };

describe("命令行起始目录", () => {
  it("只能在已添加的项目或通用 Agent 里打开", () => {
    expect(shellDirectory({ where: "mac", cwd: project }, roots)).toBe(project);
    expect(shellDirectory({ where: "vm", cwd: project }, roots)).toBe(project);
    expect(() => shellDirectory({ where: "mac", cwd: "/etc" }, roots)).toThrow("已添加的项目");
    expect(() => shellDirectory({ where: "root" as "vm", cwd: project }, roots)).toThrow("虚拟机或 Mac");
  });

  it("通用 Agent 在 Mac 上打开主目录", () => {
    expect(shellDirectory({ where: "mac", cwd: GENERAL_AGENT_DIR }, roots)).toBe(os.homedir());
    expect(shellDirectory({ where: "vm", cwd: GENERAL_AGENT_DIR }, roots)).toBe(GENERAL_AGENT_DIR);
  });

  it("虚拟机未启动或项目未挂载时拒绝", () => {
    expect(() => shellDirectory({ where: "vm", cwd: project }, { ...roots, vmRunning: false })).toThrow("未启动");
    expect(() => shellDirectory({ where: "vm", cwd: project }, { ...roots, mounted: [] })).toThrow("挂载");
  });
});
