// 处理虚拟机发来的 mac env 请求，并调度环境 agent。任务串行执行，同名请求合并。
import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import os from "node:os";
import { which } from "../hostBridge/build";
import { planProbe, probeEnv, runProbe } from "./probe";
import { envPrompt, type Target } from "./prompt";
import {
  available,
  checkName,
  expandHome,
  findReady,
  freeGiB,
  hostDirs,
  loadRegistry,
  mergeEntries,
  readyEntries,
  updateRegistry,
  verifyEntry,
  type HostDir,
  type Registry,
  type ToolEntry,
  type ToolInput,
} from "./registry";

const INSTALL_TIMEOUT_MS = 40 * 60_000;
const OUTPUT_TAIL = 16 * 1024;
const MAX_SAVE = 200;

export const ENV_USAGE = `用法：mac env <命令>
  list                          查看本机可用的编译环境
  need <名称> [版本] [用途]     需要某个环境时用，本机没有会查找或经用户确认后安装
`;

export interface EnvReply {
  code: number;
  out?: string;
}

export type Note = (text: string) => void;

export interface EnvHost {
  /** 在虚拟机里无界面运行环境 agent，结束后返回。 */
  runAgent(prompt: string): Promise<void>;
  /** 没有确认框时不安装。 */
  canConfirm(): boolean;
  confirm(title: string, detail: string): Promise<boolean>;
  /** 本机构建环境。 */
  env(): Promise<NodeJS.ProcessEnv>;
  refreshEnv(): void;
  /** 虚拟机可写的目录。 */
  shared(): string[];
  /** 登记表变化。 */
  changed(): void;
  /** 任务状态变化。 */
  progress(): void;
  log(message: string): void;
}

export interface EnvInfo {
  tools: (ToolEntry & { available: boolean })[];
  scannedAt: number | null;
  dirs: HostDir[];
  freeGiB: number | null;
  running: boolean;
  message: string;
  error: string | null;
}

interface Install {
  listeners: Set<Note>;
  output: string;
  child?: ChildProcess;
  done: Promise<EnvReply>;
}

interface Job {
  target: Target | null;
  ticket: string;
  saved: number;
  declined: boolean;
  listeners: Set<Note>;
  installs: Map<string, Install>;
  done: Promise<void>;
}

const ok = (out: string): EnvReply => ({ code: 0, out: `${out}\n` });
const fail = (out: string): EnvReply => ({ code: 1, out: `${out}\n` });
const label = (item: { name: string; version: string }) => [item.name, item.version].filter(Boolean).join(" ");
const shellWord = (value: string) => (/^[\w@%+=:,./-]+$/.test(value) ? value : `'${value.replace(/'/g, `'\\''`)}'`);

export function describeEntry(entry: ToolEntry): string {
  return [
    `${label(entry)} 可用`,
    `  路径：${entry.path}`,
    `  用法：${entry.usage}`,
    ...Object.entries(entry.env).map(([key, value]) => `  环境变量：${key}=${value}`),
  ].join("\n");
}

export function formatEnv(registry: Registry): string {
  const ready = registry.tools.filter(available);
  const missing = registry.tools.filter((item) => item.status === "missing").map((item) => item.name);
  const declined = registry.tools.filter((item) => item.status === "declined").map(label);
  return [
    registry.scannedAt ? `最近一次扫描：${new Date(registry.scannedAt).toLocaleString()}` : "还没有完整扫描过本机环境",
    ...ready.map((item) => `  ${label(item)}${item.default && readyEntries(ready, item.name).length > 1 ? "（默认）" : ""}  ${item.path}  —— ${item.usage}`),
    ...(missing.length ? [`没有找到：${missing.join("、")}`] : []),
    ...(declined.length ? [`用户拒绝安装：${declined.join("、")}`] : []),
    ...hostDirs().map((item) => `${item.label}：${item.path}`),
    "缺少环境时执行 mac env need <名称> [版本]",
  ].join("\n");
}

function parseFlags(args: string[]): { ticket: string; reason: string; rest: string[] } {
  let ticket = "";
  let reason = "";
  let i = 0;
  for (; i < args.length; i++) {
    if (args[i] === "--ticket") ticket = args[++i] ?? "";
    else if (args[i] === "--reason") reason = args[++i] ?? "";
    else break;
  }
  if (args[i] === "--") i++;
  return { ticket, reason, rest: args.slice(i) };
}

function parseTools(text: string): ToolInput[] {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new Error("save 需要一个 JSON 参数，用单引号整体括起来");
  }
  const tools = Array.isArray(value) ? value : (value as { tools?: unknown } | null)?.tools;
  if (!Array.isArray(tools) || tools.length === 0) throw new Error('JSON 应形如 {"tools":[…]}');
  if (tools.length > MAX_SAVE) throw new Error(`一次最多登记 ${MAX_SAVE} 项`);
  return tools as ToolInput[];
}

export class EnvService {
  private queue: Promise<void> = Promise.resolve();
  private readonly jobs = new Map<string, Job>();
  private active: Job | undefined;
  private message = "";
  private error: string | null = null;
  private closed = false;

  constructor(private readonly host: EnvHost) {}

  async handle(args: string[], note: Note): Promise<EnvReply> {
    const [command = "list", ...rest] = args;
    switch (command) {
      case "list":
        return ok(formatEnv(loadRegistry()));
      case "need":
        return this.need(rest, note);
      case "probe":
        return this.probe(rest);
      case "save":
        return this.save(rest);
      case "install":
        return this.install(rest, note);
      default:
        return { code: command === "help" || command === "--help" ? 0 : 2, out: ENV_USAGE };
    }
  }

  /** 完整扫描本机环境。 */
  scan(): Promise<void> {
    return this.start(null).done;
  }

  info(): EnvInfo {
    const registry = loadRegistry();
    return {
      tools: registry.tools.map((item) => ({ ...item, available: available(item) })),
      scannedAt: registry.scannedAt,
      dirs: hostDirs(),
      freeGiB: freeGiB(),
      running: this.jobs.size > 0,
      message: this.message,
      error: this.error,
    };
  }

  close(): void {
    this.closed = true;
    for (const install of this.active?.installs.values() ?? []) this.kill(install.child);
  }

  private kill(child: ChildProcess | undefined): void {
    if (!child?.pid || child.exitCode !== null) return;
    try {
      process.kill(-child.pid, "SIGKILL");
    } catch {
      // 已经退出。
    }
  }

  private async need(args: string[], note: Note): Promise<EnvReply> {
    const [raw, ...rest] = args;
    if (!raw) throw new Error("用法：mac env need <名称> [版本] [用途]");
    const name = checkName(raw);
    const version = rest[0] && /^v?\d/.test(rest[0]) ? rest.shift()! : "";
    const purpose = rest.join(" ").slice(0, 200);
    const wanted = label({ name, version });

    const tools = loadRegistry().tools;
    const ready = findReady(tools, name, version);
    if (ready) return ok(describeEntry(ready));
    if (tools.some((item) => item.name === name && item.status === "declined" && (!item.version || item.version === version))) {
      return fail(`用户此前拒绝安装 ${wanted}。如果已经手动装好，请让用户在“设置 → 设备与 Docker”里重新扫描。`);
    }

    const job = this.start({ name, version, purpose });
    job.listeners.add(note);
    note(`[cagee] 本机还没有登记 ${wanted}，由环境 agent 查找。超时或中断后重跑同一条命令即可接上。\n`);
    try {
      await job.done;
    } catch (err) {
      return fail(`环境 agent 执行失败：${(err as Error).message}`);
    } finally {
      job.listeners.delete(note);
    }

    const after = loadRegistry().tools;
    const found = findReady(after, name, version);
    if (found) return ok(describeEntry(found));
    if (job.declined) return fail(`用户拒绝安装 ${wanted}。`);
    const others = readyEntries(after, name);
    return fail(others.length ? `没有满足要求的 ${wanted}，本机现有：${others.map(label).join("、")}` : `本机没有可用的 ${wanted}，请让用户手动安装。`);
  }

  private start(target: Target | null): Job {
    const key = target ? `need:${target.name}:${target.version}` : "scan";
    const existing = this.jobs.get(key);
    if (existing) return existing;
    const job: Job = {
      target,
      ticket: randomBytes(16).toString("hex"),
      saved: 0,
      declined: false,
      listeners: new Set(),
      installs: new Map(),
      done: Promise.resolve(),
    };
    this.jobs.set(key, job);
    job.done = this.queue.then(() => this.run(job)).finally(() => {
      this.jobs.delete(key);
      this.host.progress();
    });
    this.queue = job.done.catch(() => undefined);
    this.host.progress();
    return job;
  }

  private async run(job: Job): Promise<void> {
    if (this.closed) throw new Error("cagee 正在退出");
    const { target } = job;
    // 排队期间前一个任务可能已经找到。
    if (target && findReady(loadRegistry().tools, target.name, target.version)) return;
    // 完整扫描重新评估：去掉卸载掉的、没找到的和拒绝过的记录。
    if (!target) updateRegistry((registry) => ({ ...registry, tools: registry.tools.filter(available) }));

    this.active = job;
    this.error = null;
    this.setMessage(job, target ? `正在查找 ${label(target)}` : "正在扫描本机编译环境");
    try {
      await this.host.runAgent(envPrompt(job.ticket, target));
      await Promise.all([...job.installs.values()].map((item) => item.done));
      if (!target) {
        if (!job.saved) throw new Error("环境 agent 没有登记任何结果");
        updateRegistry((registry) => ({ ...registry, scannedAt: Date.now() }));
        this.host.changed();
      }
    } catch (err) {
      this.error = (err as Error).message;
      this.host.log(`本机编译环境：${this.error}`);
      throw err;
    } finally {
      this.active = undefined;
      this.message = "";
    }
  }

  private setMessage(job: Job, message: string): void {
    this.message = message;
    for (const note of job.listeners) note(`[cagee] ${message}\n`);
    this.host.progress();
  }

  private ticketJob(ticket: string): Job {
    const job = this.active;
    if (!job || job.ticket !== ticket) {
      throw new Error("这一步只给 cagee 启动的环境 agent 用，其他会话请执行 mac env need <名称>");
    }
    return job;
  }

  private async probe(args: string[]): Promise<EnvReply> {
    const flags = parseFlags(args);
    const job = this.ticketJob(flags.ticket);
    const command = flags.rest;
    if (!command.length) throw new Error("probe 缺少命令");
    this.setMessage(job, `查找：${command.join(" ").slice(0, 160)}`);
    const env = await this.host.env();
    if (command.length === 1 && command[0] === "env") return ok(probeEnv(env));
    const plan = planProbe(command, { env, shared: this.host.shared(), extra: job.target ? [job.target.name] : [] });
    return runProbe(plan, env);
  }

  private async save(args: string[]): Promise<EnvReply> {
    const flags = parseFlags(args);
    const job = this.ticketJob(flags.ticket);
    const inputs = parseTools(flags.rest[0] ?? "");
    const options = { env: await this.host.env(), shared: this.host.shared() };
    const results = await Promise.allSettled(inputs.map((item) => verifyEntry(item, options)));
    const entries = results.flatMap((item) => (item.status === "fulfilled" ? [item.value] : []));
    const errors = results.flatMap((item) => (item.status === "rejected" ? [(item.reason as Error).message] : []));
    if (entries.length) {
      updateRegistry((registry) => ({ ...registry, tools: mergeEntries(registry.tools, entries) }));
      job.saved += entries.length;
      this.host.refreshEnv();
      this.host.changed();
      const found = entries.filter((item) => item.status === "ready").map(label);
      if (found.length) this.setMessage(job, `已登记：${found.join("、")}`);
    }
    return { code: errors.length ? 1 : 0, out: [`已登记 ${entries.length} 项`, ...errors.map((item) => `失败：${item}`), ""].join("\n") };
  }

  private async install(args: string[], note: Note): Promise<EnvReply> {
    const flags = parseFlags(args);
    const job = this.ticketJob(flags.ticket);
    const command = flags.rest;
    if (!job.target) throw new Error("完整扫描只查找不安装，缺少的记为 missing");
    if (!command.length) throw new Error("install 缺少命令");
    if (command.some((item) => /(^|\/|\s)(sudo|su)(\s|$)/.test(item))) throw new Error("需要管理员权限的安装请让用户手动完成，不要用 sudo");

    const key = JSON.stringify(command);
    let install = job.installs.get(key);
    if (!install) {
      if (job.declined) return fail("用户已经拒绝安装，不要换个方式重试。把该项记为 missing 后结束。");
      if (!this.host.canConfirm()) return fail("当前没有确认框（命令行守护进程），不能安装。请让用户自行安装。");
      const created: Install = { listeners: new Set(), output: "", done: Promise.resolve({ code: 0 }) };
      created.done = this.runInstall(job, job.target, created, command, flags.reason).catch((err: Error) => fail(err.message));
      job.installs.set(key, created);
      install = created;
    }
    // 命令重跑时接上同一次安装，先补上已有输出。
    if (install.output) note(install.output);
    install.listeners.add(note);
    try {
      return await install.done;
    } finally {
      install.listeners.delete(note);
    }
  }

  private async runInstall(job: Job, target: Target, install: Install, command: string[], reason: string): Promise<EnvReply> {
    const env = await this.host.env();
    const [program = "", ...args] = command;
    const file = program.includes("/") ? expandHome(program) : which(program, env.PATH ?? "");
    if (!file) return fail(`本机没有 ${program}`);
    const line = command.map(shellWord).join(" ");
    this.setMessage(job, `等待在 cagee 里确认安装：${line.slice(0, 160)}`);
    const allowed = await this.host.confirm(
      `安装本机编译环境：${label(target)}`,
      [
        ...(reason || target.purpose ? [`原因：${(reason || target.purpose).slice(0, 300)}`] : []),
        `命令：${line}`,
        "在 Mac 上以你的用户身份执行，使用本机网络，不经过检查网关。",
      ].join("\n\n"),
    );
    if (!allowed) {
      job.declined = true;
      const declined: ToolEntry = { name: target.name, status: "declined", version: target.version, path: "", env: {}, usage: "", default: false };
      updateRegistry((registry) => ({ ...registry, tools: mergeEntries(registry.tools, [declined]) }));
      this.host.changed();
      return fail("用户拒绝了安装，不要换个方式重试。");
    }
    if (this.closed) return fail("cagee 正在退出");

    this.setMessage(job, `正在安装：${line.slice(0, 160)}`);
    this.host.log(`安装本机编译环境：${line}`);
    const code = await new Promise<number>((resolve) => {
      const child = spawn(file, args, { env, cwd: os.homedir(), detached: true, stdio: ["ignore", "pipe", "pipe"] });
      install.child = child;
      const timer = setTimeout(() => this.kill(child), INSTALL_TIMEOUT_MS);
      const forward = (chunk: Buffer) => {
        const text = chunk.toString();
        install.output = (install.output + text).slice(-OUTPUT_TAIL);
        for (const item of install.listeners) item(text);
      };
      child.stdout.on("data", forward);
      child.stderr.on("data", forward);
      child.once("error", (err) => {
        forward(Buffer.from(`${err.message}\n`));
        clearTimeout(timer);
        resolve(127);
      });
      child.once("close", (status) => {
        clearTimeout(timer);
        resolve(status ?? 1);
      });
    });
    this.host.refreshEnv();
    this.setMessage(job, code === 0 ? "安装完成，正在登记" : `安装命令失败（退出码 ${code}）`);
    return { code, out: `安装命令结束，退出码 ${code}\n` };
  }
}
