import { describe, expect, it } from "vitest";
import { chartIndex, chartPoints, commandHint, highlightParts, matchTerms, procState, runnerPurpose, runnerTool, searchTerms } from "../src/renderer/vmFormat";

describe("虚拟机页格式化", () => {
  it("多个关键词需同时命中", () => {
    const terms = searchTerms("  Node  cage ");
    expect(terms).toEqual(["node", "cage"]);
    expect(matchTerms("node 12 cage", terms)).toBe(true);
    expect(matchTerms("node 12 root", terms)).toBe(false);
    expect(matchTerms("anything", [])).toBe(true);
  });

  it("切出高亮片段并合并重叠部分", () => {
    expect(highlightParts("Codex", ["od", "de"])).toEqual([
      { text: "C", hit: false },
      { text: "ode", hit: true },
      { text: "x", hit: false },
    ]);
    expect(highlightParts("abc", [])).toEqual([{ text: "abc", hit: false }]);
  });

  it("命令提示去掉重复的程序名", () => {
    expect(commandHint("kthreadd", "kthreadd")).toBe("");
    expect(commandHint("sh", "/bin/sh -c make")).toBe("-c make");
    expect(commandHint("sshd-session", "sshd-session: cage [priv]")).toBe("cage [priv]");
    expect(commandHint("npm run dev:ser", "npm run dev:server")).toBe("dev:server");
    expect(commandHint("MainThread", "node app.js")).toBe("node app.js");
  });

  it("识别没有会话号的监督进程", () => {
    const chat = "/usr/local/lib/cage/node /usr/local/lib/cage/run.js --agent codex --account a --acp";
    expect(runnerTool(chat)).toBe("codex");
    expect(runnerPurpose(chat)).toBe("图文对话");
    expect(runnerTool("/x/run.js --agent cursor --login --cli grok")).toBe("grok");
    expect(runnerPurpose("/x/run.js --agent cursor --login")).toBe("账号登录");
    expect(runnerTool("node other.js --agent codex")).toBe("");
  });

  it("进程状态显示中文", () => {
    expect(procState("S")).toBe("休眠（S）");
    expect(procState("?")).toBe("?");
    expect(procState("")).toBe("—");
  });

  it("曲线靠右对齐，悬停位置对应采样", () => {
    const points = chartPoints([0, 100], 11, 100, 100, 40);
    expect(points.map(([x]) => x)).toEqual([90, 100]);
    expect(points[1]![1]).toBeLessThan(points[0]![1]);
    expect(chartIndex(0.5, 2, 11)).toBe(-1);
    expect(chartIndex(0.9, 2, 11)).toBe(0);
    expect(chartIndex(1, 2, 11)).toBe(1);
  });
});