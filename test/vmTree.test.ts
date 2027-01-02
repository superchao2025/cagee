import { describe, expect, it } from "vitest";
import {
  branchPids,
  buildProcForest,
  buildProcList,
  flattenProcForest,
  isSessionRoot,
  openMatchingBranches,
  sortProcForest,
  subtreePids,
  withAncestors,
  type TreeProc,
} from "../src/renderer/vmTree";

const proc = (pid: number, ppid: number, extra: Partial<TreeProc> = {}): TreeProc => ({
  pid,
  ppid,
  name: extra.name ?? `p${pid}`,
  command: extra.command ?? extra.name ?? `p${pid}`,
  user: extra.user ?? "cage",
  cpu: extra.cpu ?? 0,
  rssBytes: extra.rssBytes ?? 10,
  elapsedSec: extra.elapsedSec ?? 1,
  sessionId: extra.sessionId,
  agent: extra.agent,
});

describe("进程树折叠", () => {
  const session = "e8f0c9ba-186b-4126-9a92-e0b920674684";
  const list = [
    proc(10, 1, { name: "node", command: "/usr/local/lib/cage/node /usr/local/lib/cage/run.js --session " + session, sessionId: session, cpu: 1, rssBytes: 20 }),
    proc(11, 10, { name: "bash", sessionId: session, cpu: 0, rssBytes: 3 }),
    proc(12, 11, { name: "npm run dev:ser", sessionId: session, cpu: 0, rssBytes: 13 }),
    proc(13, 12, { name: "node", sessionId: session, cpu: 2, rssBytes: 35 }),
    proc(20, 1, { name: "sshd", cpu: 0, rssBytes: 8 }),
    proc(21, 20, { name: "bash", cpu: 0, rssBytes: 4 }),
  ];

  it("识别会话监督进程", () => {
    expect(isSessionRoot(list[0]!)).toBe(true);
    expect(isSessionRoot(list[1]!)).toBe(false);
  });

  it("会话进程从系统父进程下拆出来单独成树", () => {
    const nested = [
      proc(20, 1, { name: "sshd" }),
      proc(10, 20, { name: "node", command: "/usr/local/lib/cage/run.js --session " + session, sessionId: session }),
      proc(11, 10, { name: "bash", sessionId: session }),
    ];
    const forest = buildProcForest(nested);
    expect(forest.map((node) => node.proc.pid)).toEqual([20, 10]);
    expect(forest[1]?.children[0]?.proc.pid).toBe(11);
  });

  it("init 拉起的系统服务各自成行", () => {
    const forest = buildProcForest([proc(1, 0, { name: "systemd" }), proc(20, 1, { name: "sshd" }), proc(30, 1, { name: "cron" })]);
    expect(forest.map((node) => node.proc.pid)).toEqual([1, 20, 30]);
  });

  it("整棵会话树的进程号可一次取出", () => {
    expect(subtreePids(buildProcForest(list)[0]!)).toEqual([10, 11, 12, 13]);
  });

  it("按父子关系收成树，并汇总 CPU 和内存", () => {
    const forest = buildProcForest(list);
    expect(forest.map((node) => node.proc.pid)).toEqual([10, 20]);
    const root = forest[0]!;
    expect(root.descendants).toBe(3);
    expect(root.cpu).toBe(3);
    expect(root.rssBytes).toBe(71);
    expect(root.children[0]?.children[0]?.proc.pid).toBe(12);
    expect(forest[1]?.children[0]?.proc.pid).toBe(21);
  });

  it("默认只展开指定节点，折叠时不铺开子进程", () => {
    const forest = buildProcForest(list);
    const collapsed = flattenProcForest(forest, () => false);
    expect(collapsed.map((row) => row.node.proc.pid)).toEqual([10, 20]);
    const opened = flattenProcForest(forest, (node) => node.proc.pid === 10);
    expect(opened.map((row) => [row.node.proc.pid, row.depth])).toEqual([
      [10, 0],
      [11, 1],
      [20, 0],
    ]);
  });

  it("搜索子进程时补上祖先并展开路径", () => {
    const matched = list.filter((item) => item.name === "node" && item.pid === 13);
    const kept = withAncestors(list, matched);
    expect(kept.map((item) => item.pid)).toEqual([10, 11, 12, 13]);
    const forest = buildProcForest(kept);
    expect([...openMatchingBranches(forest, new Set([13]))].sort((a, b) => a - b)).toEqual([10, 11, 12]);
  });

  it("排序时按整组汇总后的 CPU 比较", () => {
    const forest = buildProcForest(list);
    sortProcForest(forest, "cpu", -1, () => "");
    expect(forest.map((node) => node.proc.pid)).toEqual([10, 20]);
  });

  it("CPU 相同时会话进程在前，其次内存大的在前", () => {
    const forest = buildProcList([proc(1, 0), proc(2, 0, { rssBytes: 50 }), proc(3, 0, { sessionId: session })]);
    sortProcForest(forest, "cpu", -1, () => "");
    expect(forest.map((node) => node.proc.pid)).toEqual([3, 2, 1]);
  });

  it("按会话排序时没有会话的进程总在后面", () => {
    const forest = buildProcList([proc(1, 0), proc(2, 0, { sessionId: "a" }), proc(3, 0, { sessionId: "b" })]);
    sortProcForest(forest, "session", 1, (item) => item.sessionId ?? "");
    expect(forest.map((node) => node.proc.pid)).toEqual([2, 3, 1]);
    sortProcForest(forest, "session", -1, (item) => item.sessionId ?? "");
    expect(forest.map((node) => node.proc.pid)).toEqual([3, 2, 1]);
  });

  it("按名称排序可用显示名", () => {
    const forest = buildProcList([proc(1, 0, { name: "a" }), proc(2, 0, { name: "b" })]);
    sortProcForest(forest, "name", 1, () => "", (item) => (item.pid === 1 ? "z" : item.name));
    expect(forest.map((node) => node.proc.pid)).toEqual([2, 1]);
  });

  it("平铺列表每个进程一行，只算自身占用", () => {
    const flat = buildProcList(list);
    expect(flat).toHaveLength(list.length);
    expect(flat[0]).toMatchObject({ descendants: 0, cpu: 1, rssBytes: 20 });
  });

  it("取出所有可展开的分支", () => {
    expect(branchPids(buildProcForest(list))).toEqual([10, 11, 12, 20]);
  });
});
