import fs from "node:fs";
import { describe, expect, it } from "vitest";
import { criticalChecks, emptyReport, failures, setCheck } from "../src/core/checks/report";
import type { Status } from "../src/core/daemon";
import { elapsedText, fixOf, homeView, issuesOf, lineFor, MASCOTS, POSES, recentProjects, stepsOf, tips, waiting } from "../src/renderer/homeModel";

function status(patch: Record<string, unknown> = {}): Status {
  return {
    phase: "ready",
    message: "网络已放行",
    gate: { mode: "open", reason: "", suspended: {} },
    channel: { state: "ok", action: "manual" },
    report: null,
    blocked: {},
    ...patch,
  } as unknown as Status;
}

describe("启动页", () => {
  it("每个角色的每种姿态都有图", () => {
    for (const pose of POSES) for (const name of MASCOTS) expect(fs.existsSync(`src/renderer/mascots/${pose}-${name}.webp`)).toBe(true);
  });

  it("角色姿态跟随环境状态", () => {
    expect(homeView(undefined, 500)).toMatchObject({ scene: "connecting", pose: "work" });
    expect(homeView(undefined, 5_000)).toMatchObject({ scene: "offline", pose: "worry" });
    expect(homeView(status(), 0).pose).toBe("cheer");
    expect(homeView(status({ phase: "checking", message: "" }), 0).pose).toBe("work");
    expect(homeView(status({ phase: "paused" }), 0).pose).toBe("sleep");
    expect(homeView(status({ phase: "stopped", message: "正在关闭虚拟机" }), 0).scene).toBe("closing");
    expect(homeView(status({ phase: "stopped", message: "虚拟机意外退出，请重新启动" }), 0)).toMatchObject({ scene: "stopped", pose: "worry" });
    expect(homeView(status({ gate: { mode: "open", suspended: { all: "超时" } } }), 0)).toMatchObject({ scene: "shaky", pose: "worry" });
    const lost = status({ phase: "starting", channel: { state: "lost", action: "restart" } });
    expect(homeView(lost, 0).pose).toBe("work");
    expect(waiting(lost)).toBe(true);
    expect(waiting(status())).toBe(false);
  });

  it("安装步骤只在需要时出现", () => {
    expect(stepsOf("checking", false).map((step) => step.state)).toEqual(["done", "active", "todo"]);
    expect(stepsOf("checking", true).map((step) => step.label)).toEqual(["启动虚拟机", "安装组件", "网络检查", "放行外网"]);
    expect(elapsedText(65_400)).toBe("1:05");
  });

  it("列出没通过的检查并给出处理办法", () => {
    const report = emptyReport("r");
    for (const [id] of criticalChecks) setCheck(report, id, "passed", "ok");
    setCheck(report, "guest_settings", "failed", "不一致");
    setCheck(report, "exit_consistency", "unknown", "无回复");
    const blocked = status({ phase: "blocked", report, message: failures(report).join("\n") });
    expect(homeView(blocked, 0)).toMatchObject({ scene: "blocked", fromChecks: true });
    expect(homeView(blocked, 0).desc).toContain("2 项");
    expect(issuesOf(blocked).map((item) => item.id)).toEqual(["guest_settings", "exit_consistency"]);
    expect(fixOf(issuesOf(blocked))).toEqual({ fix: "settings", id: "exit_consistency" });
    expect(fixOf([])).toBeUndefined();
  });

  it("台词齐全", () => {
    for (const scene of ["starting", "installing", "checking", "paused", "ready", "blocked"] as const) {
      for (const pose of POSES) for (const name of MASCOTS) for (let n = 0; n < 12; n++) expect(lineFor(scene, pose, name, n)).toBeTruthy();
    }
    expect(tips.length).toBeGreaterThan(1);
  });

  it("上次的项目排第一，其余按最近使用", () => {
    const used = [
      { project: "/c", at: 5 },
      { project: "/c", at: 9 },
      { project: "/b", at: 7 },
      { project: undefined, at: 99 },
    ];
    expect(recentProjects(["/a", "/b", "/c"], "/a", used)).toEqual([
      { project: "/a", at: 0 },
      { project: "/c", at: 9 },
      { project: "/b", at: 7 },
    ]);
  });
});
