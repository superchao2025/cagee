// 虚拟机内采集 CPU、内存、磁盘和进程；也可按 PID 与启动时间结束 cage 用户的进程。
// 不得引用 src/core。
import fs from "node:fs";
import os from "node:os";

export const SAMPLE_MS = 500;
export const CLK_TCK = 100;
export const KILL_USER = "cage";

export interface CpuTimes {
  idle: number;
  total: number;
}

export interface ProcStat {
  pid: number;
  comm: string;
  state: string;
  ppid: number;
  utime: number;
  stime: number;
  threads: number;
  startTime: number;
  rssPages: number;
}

export interface SessionRef {
  sessionId: string;
  agent: string;
}

export interface VmProcess {
  pid: number;
  ppid: number;
  user: string;
  name: string;
  command: string;
  state: string;
  threads: number;
  cpu: number;
  rssBytes: number;
  startTime: number;
  elapsedSec: number;
  sessionId?: string;
  agent?: string;
}

export interface VmStats {
  collectedAt: number;
  uptimeSec: number;
  load: [number, number, number];
  cpus: number;
  cpu: { total: number; cores: number[] };
  memory: {
    totalBytes: number;
    availableBytes: number;
    usedBytes: number;
    cachedBytes: number;
    swapTotalBytes: number;
    swapUsedBytes: number;
  };
  disk: { totalBytes: number; usedBytes: number; availableBytes: number };
  processes: VmProcess[];
}

export interface ProcSample {
  stat: ProcStat;
  uid: number;
  command: string;
}

/** 解析 /proc/stat 的 cpu 行，返回 idle（含 iowait）与合计。 */
export function parseCpuLine(line: string): CpuTimes | undefined {
  const parts = line.trim().split(/\s+/);
  if (!parts[0]?.startsWith("cpu")) return undefined;
  const nums = parts.slice(1).map(Number);
  if (nums.length < 4 || nums.some((n) => !Number.isFinite(n))) return undefined;
  const idle = (nums[3] ?? 0) + (nums[4] ?? 0);
  const total = nums.reduce((sum, n) => sum + n, 0);
  return { idle, total };
}

export function parseProcStat(text: string): { total: CpuTimes; cores: CpuTimes[] } {
  let total: CpuTimes | undefined;
  const cores: CpuTimes[] = [];
  for (const line of text.split("\n")) {
    if (!line.startsWith("cpu")) continue;
    const parsed = parseCpuLine(line);
    if (!parsed) continue;
    if (line.startsWith("cpu ")) total = parsed;
    else cores.push(parsed);
  }
  if (!total) throw new Error("无法解析 /proc/stat");
  return { total, cores };
}

/** 两次采样之间的占用百分比，范围 0–100。 */
export function cpuPercent(before: CpuTimes, after: CpuTimes): number {
  const total = after.total - before.total;
  if (total <= 0) return 0;
  const idle = after.idle - before.idle;
  return clampPercent(((total - idle) / total) * 100);
}

/**
 * 解析 /proc/[pid]/stat。comm 可能含空格和括号，取第一对括号。
 * 字段编号见 proc(5)：state=3, ppid=4, utime=14, stime=15, threads=20, starttime=22, rss=24。
 */
export function parsePidStat(text: string): ProcStat | undefined {
  const open = text.indexOf("(");
  const close = text.lastIndexOf(")");
  if (open < 0 || close < open) return undefined;
  const pid = Number(text.slice(0, open).trim());
  const comm = text.slice(open + 1, close);
  const rest = text.slice(close + 1).trim().split(/\s+/);
  if (!Number.isInteger(pid) || rest.length < 22) return undefined;
  const num = (index: number) => Number(rest[index]);
  const stat: ProcStat = {
    pid,
    comm,
    state: rest[0] ?? "",
    ppid: num(1),
    utime: num(11),
    stime: num(12),
    threads: num(17),
    startTime: num(19),
    rssPages: num(21),
  };
  if ([stat.ppid, stat.utime, stat.stime, stat.threads, stat.startTime, stat.rssPages].some((n) => !Number.isFinite(n))) {
    return undefined;
  }
  return stat;
}

export function parseMeminfo(text: string): VmStats["memory"] {
  const kb = (name: string) => {
    const match = new RegExp(`^${name}:\\s+(\\d+)`, "m").exec(text);
    return match ? Number(match[1]) * 1024 : 0;
  };
  const totalBytes = kb("MemTotal");
  const availableBytes = kb("MemAvailable") || kb("MemFree");
  const cachedBytes = kb("Cached") + kb("Buffers") + kb("SReclaimable");
  const swapTotalBytes = kb("SwapTotal");
  const swapUsedBytes = Math.max(0, swapTotalBytes - kb("SwapFree"));
  return {
    totalBytes,
    availableBytes,
    usedBytes: Math.max(0, totalBytes - availableBytes),
    cachedBytes,
    swapTotalBytes,
    swapUsedBytes,
  };
}

export function parseLoadavg(text: string): [number, number, number] {
  const parts = text.trim().split(/\s+/);
  return [Number(parts[0]) || 0, Number(parts[1]) || 0, Number(parts[2]) || 0];
}

export function parseUptime(text: string): number {
  return Number(text.trim().split(/\s+/)[0]) || 0;
}

export function parseUid(status: string): number | undefined {
  const match = /^Uid:\s+(\d+)/m.exec(status);
  return match ? Number(match[1]) : undefined;
}

export function parsePasswd(text: string): Map<number, string> {
  const users = new Map<number, string>();
  for (const line of text.split("\n")) {
    const parts = line.split(":");
    if (parts.length < 3) continue;
    const uid = Number(parts[2]);
    if (parts[0] && Number.isInteger(uid) && !users.has(uid)) users.set(uid, parts[0]);
  }
  return users;
}

export function decodeCmdline(raw: string): string {
  return raw.replace(/\0/g, " ").trim();
}

const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";

/** 从 run.js 命令行取出 --session 与 --agent。 */
export function parseRunSession(command: string): SessionRef | undefined {
  if (!command.includes("run.js")) return undefined;
  const sessionId = new RegExp(`(?:^|\\s)--session(?:\\s+|=)(${UUID})(?:\\s|$)`, "i").exec(command)?.[1];
  const agent = /(?:^|\s)--agent(?:\s+|=)(claude|cursor|codex)(?:\s|$)/.exec(command)?.[1];
  if (!sessionId || !agent) return undefined;
  return { sessionId, agent };
}

/** 沿父进程链找到所属会话；找不到则返回 undefined。 */
export function findSession(
  pid: number,
  byPid: Map<number, { ppid: number; command: string }>,
): SessionRef | undefined {
  const seen = new Set<number>();
  let current: number | undefined = pid;
  while (current != null && current > 0 && !seen.has(current)) {
    seen.add(current);
    const proc = byPid.get(current);
    if (!proc) return undefined;
    const session = parseRunSession(proc.command);
    if (session) return session;
    current = proc.ppid;
  }
  return undefined;
}

export function isCollector(pid: number, command: string, selfPid: number): boolean {
  return pid === selfPid || /(?:^|\/)vmstat\.js(?:\s|$)/.test(command);
}

/** 进程 CPU：与 top 一致，单核占满为 100%，可超过 100%。 */
export function processCpuPercent(deltaTicks: number, elapsedSec: number, clkTck = CLK_TCK): number {
  if (elapsedSec <= 0 || deltaTicks <= 0) return 0;
  return Math.round((deltaTicks / clkTck / elapsedSec) * 1000) / 10;
}

export function diskUsage(stat: { bsize: number; blocks: number; bfree: number; bavail: number }): VmStats["disk"] {
  const totalBytes = stat.blocks * stat.bsize;
  const availableBytes = stat.bavail * stat.bsize;
  const usedBytes = Math.max(0, (stat.blocks - stat.bfree) * stat.bsize);
  return { totalBytes, usedBytes, availableBytes };
}

export function assertKillable(options: {
  pid: number;
  expectedStartTime: number;
  actualStartTime: number | undefined;
  user: string | undefined;
  selfPid: number;
}): void {
  const { pid, expectedStartTime, actualStartTime, user, selfPid } = options;
  if (!Number.isInteger(pid) || pid <= 1) throw new Error("不能结束该进程");
  if (pid === selfPid) throw new Error("不能结束采集进程");
  if (actualStartTime == null) throw new Error("进程已退出");
  if (actualStartTime !== expectedStartTime) throw new Error("进程已变化，请刷新后再试");
  if (user !== KILL_USER) throw new Error("只能结束 cage 用户的进程");
}

function clampPercent(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.round(Math.min(100, Math.max(0, value)) * 10) / 10;
}

function read(file: string): string {
  return fs.readFileSync(file, "utf8");
}

function pageSize(): number {
  return 4096;
}

function listPids(): number[] {
  return fs
    .readdirSync("/proc")
    .filter((name) => /^\d+$/.test(name))
    .map(Number);
}

function readSample(pid: number): ProcSample | undefined {
  try {
    const stat = parsePidStat(read(`/proc/${pid}/stat`));
    if (!stat) return undefined;
    const uid = parseUid(read(`/proc/${pid}/status`));
    if (uid == null) return undefined;
    let command = "";
    try {
      command = decodeCmdline(read(`/proc/${pid}/cmdline`));
    } catch {
      command = "";
    }
    return { stat, uid, command: command || stat.comm };
  } catch {
    return undefined;
  }
}

function snapshot(): Map<number, ProcSample> {
  const samples = new Map<number, ProcSample>();
  for (const pid of listPids()) {
    const sample = readSample(pid);
    if (sample) samples.set(pid, sample);
  }
  return samples;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function collectStats(sampleMs = SAMPLE_MS): Promise<VmStats> {
  const users = parsePasswd(read("/etc/passwd"));
  const firstCpu = parseProcStat(read("/proc/stat"));
  const firstProcs = snapshot();
  const started = Date.now();
  await sleep(sampleMs);
  const elapsedSec = Math.max(0.001, (Date.now() - started) / 1000);
  const secondCpu = parseProcStat(read("/proc/stat"));
  const secondProcs = snapshot();
  const memory = parseMeminfo(read("/proc/meminfo"));
  const load = parseLoadavg(read("/proc/loadavg"));
  const uptimeSec = parseUptime(read("/proc/uptime"));
  const disk = diskUsage(fs.statfsSync("/"));
  const rssPage = pageSize();
  const selfPid = process.pid;

  const tree = new Map<number, { ppid: number; command: string }>();
  for (const [pid, sample] of secondProcs) {
    tree.set(pid, { ppid: sample.stat.ppid, command: sample.command });
  }

  const processes: VmProcess[] = [];
  for (const [pid, sample] of secondProcs) {
    if (isCollector(pid, sample.command, selfPid)) continue;
    const prev = firstProcs.get(pid);
    const ticksNow = sample.stat.utime + sample.stat.stime;
    const ticksPrev = prev && prev.stat.startTime === sample.stat.startTime ? prev.stat.utime + prev.stat.stime : ticksNow;
    const session = findSession(pid, tree);
    processes.push({
      pid,
      ppid: sample.stat.ppid,
      user: users.get(sample.uid) ?? String(sample.uid),
      name: sample.stat.comm,
      command: sample.command,
      state: sample.stat.state,
      threads: sample.stat.threads,
      cpu: processCpuPercent(ticksNow - ticksPrev, elapsedSec),
      rssBytes: Math.max(0, sample.stat.rssPages) * rssPage,
      startTime: sample.stat.startTime,
      elapsedSec: Math.max(0, Math.round(uptimeSec - sample.stat.startTime / CLK_TCK)),
      sessionId: session?.sessionId,
      agent: session?.agent,
    });
  }

  const cores = secondCpu.cores.map((core, index) => cpuPercent(firstCpu.cores[index] ?? core, core));
  return {
    collectedAt: Date.now(),
    uptimeSec: Math.round(uptimeSec),
    load,
    cpus: cores.length || os.cpus().length || 1,
    cpu: { total: cpuPercent(firstCpu.total, secondCpu.total), cores },
    memory,
    disk,
    processes,
  };
}

export function killProcess(pid: number, startTime: number, force: boolean): void {
  let actualStartTime: number | undefined;
  let user: string | undefined;
  try {
    const stat = parsePidStat(read(`/proc/${pid}/stat`));
    actualStartTime = stat?.startTime;
    const uid = parseUid(read(`/proc/${pid}/status`));
    if (uid != null) user = parsePasswd(read("/etc/passwd")).get(uid) ?? String(uid);
  } catch {
    actualStartTime = undefined;
  }
  assertKillable({ pid, expectedStartTime: startTime, actualStartTime, user, selfPid: process.pid });
  process.kill(pid, force ? "SIGKILL" : "SIGTERM");
}

async function main(): Promise<void> {
  const [action, pidRaw, startRaw, forceRaw] = process.argv.slice(2);
  if (action === "kill") {
    const pid = Number(pidRaw);
    const startTime = Number(startRaw);
    if (!Number.isInteger(pid) || !Number.isFinite(startTime)) throw new Error("结束进程参数无效");
    killProcess(pid, startTime, forceRaw === "force" || forceRaw === "1");
    process.stdout.write(`${JSON.stringify({ ok: true })}\n`);
    return;
  }
  const stats = await collectStats();
  process.stdout.write(`${JSON.stringify(stats)}\n`);
}

const invoked = /(?:^|\/)vmstat\.js$/.test(process.argv[1] ?? "");
if (invoked) {
  main().catch((err: Error) => {
    process.stderr.write(`${err.message}\n`);
    process.exit(1);
  });
}
