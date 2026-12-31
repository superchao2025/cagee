import { describe, expect, it } from "vitest";
import {
  assertKillable,
  cpuPercent,
  decodeCmdline,
  diskUsage,
  findSession,
  isCollector,
  parseCpuLine,
  parseLoadavg,
  parseMeminfo,
  parsePasswd,
  parsePidStat,
  parseProcStat,
  parseRunSession,
  parseUid,
  parseUptime,
  processCpuPercent,
} from "../src/guest/vmstat";

const pidStat = (pid: number, comm: string, extra: Partial<Record<string, number | string>> = {}) => {
  const state = extra.state ?? "S";
  const ppid = extra.ppid ?? 1;
  const utime = extra.utime ?? 10;
  const stime = extra.stime ?? 5;
  const threads = extra.threads ?? 2;
  const startTime = extra.startTime ?? 1000;
  const rss = extra.rss ?? 20;
  return `${pid} (${comm}) ${state} ${ppid} 0 0 0 0 0 0 0 0 0 ${utime} ${stime} 0 0 20 0 ${threads} 0 ${startTime} 0 ${rss}`;
};

describe("虚拟机监控采集", () => {
  it("解析 /proc/stat 的总 CPU 与每核时间", () => {
    const parsed = parseProcStat(["cpu  10 0 10 80 0 0 0 0 0 0", "cpu0 5 0 5 40 0 0 0 0 0 0", "cpu1 5 0 5 40 0 0 0 0 0 0", "intr 1"].join("\n"));
    expect(parsed.total).toEqual({ idle: 80, total: 100 });
    expect(parsed.cores).toHaveLength(2);
    expect(parseCpuLine("cpu 1 2 3")).toBeUndefined();
  });

  it("按两次采样计算 CPU 占用", () => {
    expect(cpuPercent({ idle: 80, total: 100 }, { idle: 90, total: 200 })).toBe(90);
    expect(cpuPercent({ idle: 10, total: 10 }, { idle: 10, total: 10 })).toBe(0);
  });

  it("解析带空格和括号的进程名", () => {
    const stat = parsePidStat(pidStat(42, "foo (bar) baz", { ppid: 7, utime: 11, stime: 4, threads: 3, startTime: 2500, rss: 9 }));
    expect(stat).toMatchObject({ pid: 42, comm: "foo (bar) baz", ppid: 7, utime: 11, stime: 4, threads: 3, startTime: 2500, rssPages: 9 });
    expect(parsePidStat("bad")).toBeUndefined();
  });

  it("进程 CPU 与 top 一致，单进程可超过 100%", () => {
    expect(processCpuPercent(100, 0.5)).toBe(200);
    expect(processCpuPercent(0, 1)).toBe(0);
  });

  it("解析内存、负载、运行时间和用户", () => {
    const memory = parseMeminfo(["MemTotal:        8000 kB", "MemAvailable:    3000 kB", "Cached:          1000 kB", "Buffers:          200 kB", "SReclaimable:     100 kB", "SwapTotal:        500 kB", "SwapFree:         200 kB"].join("\n"));
    expect(memory.totalBytes).toBe(8000 * 1024);
    expect(memory.usedBytes).toBe(5000 * 1024);
    expect(memory.cachedBytes).toBe(1300 * 1024);
    expect(memory.swapUsedBytes).toBe(300 * 1024);
    expect(parseLoadavg("0.10 0.20 0.30 1/100 9")).toEqual([0.1, 0.2, 0.3]);
    expect(parseUptime("123.45 67.89")).toBe(123.45);
    expect(parseUid("Name:\tnode\nUid:\t1000\t1000\t1000\t1000\n")).toBe(1000);
    expect(parsePasswd("root:x:0:0:root:/root:/bin/bash\ncage:x:1000:1000::/home/cage:/bin/bash\n").get(1000)).toBe("cage");
    expect(decodeCmdline("node\0/usr/local/lib/cage/run.js\0--session\0abc\0")).toBe("node /usr/local/lib/cage/run.js --session abc");
  });

  it("从 run.js 命令行识别会话，并沿父进程链归属", () => {
    const session = "11111111-1111-4111-8111-111111111111";
    expect(parseRunSession(`/usr/local/lib/cage/node /usr/local/lib/cage/run.js --agent claude --session ${session}`)).toEqual({
      sessionId: session,
      agent: "claude",
    });
    expect(parseRunSession("chromium")).toBeUndefined();
    const tree = new Map([
      [10, { ppid: 1, command: `/usr/local/lib/cage/node /usr/local/lib/cage/run.js --agent cursor --session ${session}` }],
      [11, { ppid: 10, command: "cursor-agent" }],
      [12, { ppid: 11, command: "bash" }],
    ]);
    expect(findSession(12, tree)).toEqual({ sessionId: session, agent: "cursor" });
    expect(findSession(99, tree)).toBeUndefined();
  });

  it("过滤采集脚本自身", () => {
    expect(isCollector(8, "/usr/local/lib/cage/node /usr/local/lib/cage/vmstat.js", 8)).toBe(true);
    expect(isCollector(9, "/usr/local/lib/cage/node /usr/local/lib/cage/vmstat.js", 1)).toBe(true);
    expect(isCollector(9, "claude", 1)).toBe(false);
  });

  it("结束进程时校验启动时间和用户", () => {
    expect(() => assertKillable({ pid: 1, expectedStartTime: 1, actualStartTime: 1, user: "cage", selfPid: 9 })).toThrow("不能结束该进程");
    expect(() => assertKillable({ pid: 9, expectedStartTime: 1, actualStartTime: 1, user: "cage", selfPid: 9 })).toThrow("不能结束采集进程");
    expect(() => assertKillable({ pid: 20, expectedStartTime: 1, actualStartTime: undefined, user: "cage", selfPid: 9 })).toThrow("进程已退出");
    expect(() => assertKillable({ pid: 20, expectedStartTime: 1, actualStartTime: 2, user: "cage", selfPid: 9 })).toThrow("进程已变化");
    expect(() => assertKillable({ pid: 20, expectedStartTime: 1, actualStartTime: 1, user: "root", selfPid: 9 })).toThrow("只能结束 cage 用户的进程");
    expect(() => assertKillable({ pid: 20, expectedStartTime: 1, actualStartTime: 1, user: "cage", selfPid: 9 })).not.toThrow();
  });

  it("按 statfs 计算磁盘占用", () => {
    expect(diskUsage({ bsize: 100, blocks: 10, bfree: 4, bavail: 3 })).toEqual({
      totalBytes: 1000,
      usedBytes: 600,
      availableBytes: 300,
    });
  });
});
