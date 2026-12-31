// cage 命令行：守护进程的客户端。会话在当前终端里通过 ssh 进入虚拟机。
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline/promises";
import { daemonAlive, request, startDaemonServer } from "../core/api";
import {
  loadConfig,
  saveConfig,
  checkWorkspace,
  checkDependency,
  resolveShareList,
  suggestedDependencies,
  type Config,
  type HostBridgeConfig,
} from "../core/config";
import { Daemon, type LimitChoice, type LimitProposal, type Status } from "../core/daemon";
import { runSessionLoop, type LimitDecision } from "../core/sessionLoop";
import type { BridgeInfo } from "../core/hostBridge";
import { AGENT_LABEL } from "../guest/common";
import { isAgent, type Agent } from "../core/gateway/policy";
import { ensureDirs, paths } from "../core/paths";
import { sessionContext } from "../core/sessionContext";
import { sshArgs } from "../core/vm/ssh";

const HELP = `用法：cage <命令>

  up                       启动虚拟机并执行网络检查
  stop                     关闭虚拟机
  status [--json]          查看状态与检查结果
  check                    立即重新检查
  pause | resume           暂停 / 恢复出网
  claude [参数...]          在虚拟机内运行 Claude Code（--cage-account 指定账号）
  cursor [参数...]          在虚拟机内运行 Cursor CLI（--cage-account 指定账号）
  grok [参数...]            在虚拟机内运行 Grok CLI（--cage-account 指定账号）
  codex [参数...]           在虚拟机内运行 Codex CLI（--cage-account 指定账号）
  login <claude|cursor|grok|codex> [--name 名称]
  accounts [list | usage | use <类型> <名称> | remove <类型> <名称>]
  workspace [list | add [目录] | remove <目录> | root [list | add [目录] | remove <目录>]]
  dep [list | add [目录] | add-common | remove <目录>]
  config [show | upstream system [绑定IP] | upstream proxy <URL> | upstream system-proxy
          | exit <static|dynamic> [any|country|region|city] | exit rebind | switch <ask|off>
          | handoff claude,codex,cursor | ports on|off | vm cpus <核数> | vm memory <G>
          | vm disk <G> | vm swap <G>
          | bridge adb|emulators|ios|docker|host-build on|off]
  devices                  查看虚拟机可用的本机设备与容器
  context                  查看发给每个会话的通用说明
  ports                    查看虚拟机服务映射到本机的端口
  browser                  打开虚拟机浏览器窗口
  daemon                   前台运行守护进程
  shutdown                 退出守护进程
`;

const out = (text = "") => process.stdout.write(`${text}\n`);
const note = (text: string) => process.stderr.write(`[cage] ${text}\n`);

function selfEnv(): NodeJS.ProcessEnv {
  return process.versions.electron ? { ...process.env, ELECTRON_RUN_AS_NODE: "1" } : process.env;
}

async function ensureDaemon(): Promise<void> {
  if (await daemonAlive()) return;
  ensureDirs();
  const log = fs.openSync(path.join(paths.logs, "daemon.out"), "a", 0o600);
  spawn(process.execPath, [__filename, "daemon"], { detached: true, stdio: ["ignore", log, log], env: selfEnv() }).unref();
  fs.closeSync(log);
  for (let i = 0; i < 100; i++) {
    await new Promise((resolve) => setTimeout(resolve, 150));
    if (await daemonAlive()) return;
  }
  throw new Error(`守护进程启动失败，请查看 ${path.join(paths.logs, "daemon.out")}`);
}

async function requireDaemon(): Promise<void> {
  if (!(await daemonAlive())) throw new Error("cagee 未运行，请先执行 cage up");
}

/** 调用耗时接口，同时把阶段变化打印出来。 */
async function follow(route: "/up" | "/check"): Promise<Status> {
  let last = "";
  const timer = setInterval(() => {
    void request("GET", "/status").then(
      (status) => {
        if (status.message !== last && status.phase !== "ready" && status.phase !== "blocked") note((last = status.message));
      },
      () => undefined,
    );
  }, 700);
  try {
    return await request("POST", route);
  } finally {
    clearInterval(timer);
  }
}

const mark = { passed: "✔", failed: "✘", unknown: "？" } as const;

function printStatus(status: Status): void {
  out(`状态：${status.phase}  网关：${status.gate.mode}  连接数：${status.gate.connections}`);
  if (status.phase !== "blocked") out(status.message);
  if (status.exit) {
    const { ip, location } = status.exit;
    out(`出口：${ip}（${[location.countryCode, location.region, location.city].filter(Boolean).join(" / ")}）`);
  }
  for (const check of status.report?.checks ?? []) {
    out(`  ${mark[check.state]} ${check.title}：${check.evidence}`);
    if (check.state !== "passed") out(`      处理建议：${check.remedy}`);
  }
  for (const [agent, verdict] of Object.entries(status.targets ?? {})) {
    const restricted = status.blocked?.[agent as Agent] ? "（当前受限）" : "";
    out(`  ${mark[verdict.state]} ${agent} 目标域名：${verdict.detail}${restricted}`);
  }
  for (const agent of ["claude", "cursor", "codex"] as const) {
    const install = status.vm.install?.[agent];
    if (!install) continue;
    const percent = install.progress == null ? "" : ` ${Math.round(install.progress)}%`;
    out(`  ${agent} 安装：${install.state}${percent} ${install.message}`);
  }
  if (status.phase === "blocked" && !status.report) out(status.message);
  if (status.vm.needsRestart) out("虚拟机配置已变化，正在自动重启。");
  printPorts(status);
}

function printPorts(status: Status): void {
  if (!status.config.forwardPorts) {
    out("端口映射已关闭");
    return;
  }
  if (!status.vm.running) {
    out("虚拟机未运行，没有端口映射");
    return;
  }
  if (status.ports.length === 0) {
    out("当前没有可映射的虚拟机服务");
    return;
  }
  for (const item of status.ports) {
    if (item.state === "mapped" && item.host != null) out(`  ${item.guest} → 127.0.0.1:${item.host}`);
    else out(`  ${item.guest} → 冲突，未能映射`);
  }
}

async function openBrowser(): Promise<void> {
  let binary: string;
  let args: string[];
  if (process.versions.electron) {
    binary = process.execPath;
    args = ["--browser"];
  } else {
    try {
      binary = require("electron") as unknown as string;
    } catch {
      note("没有找到 Electron，无法打开浏览器窗口");
      return;
    }
    args = [path.resolve(__dirname, "..", ".."), "--browser"];
  }
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  spawn(binary, args, { detached: true, stdio: "ignore", env }).unref();
}

function ssh(remoteCommand: string, tty: boolean): Promise<number> {
  return new Promise((resolve, reject) => {
    const child = spawn("/usr/bin/ssh", [...sshArgs([tty ? "-tt" : "-T", "-o", "BatchMode=yes"]), remoteCommand], { stdio: "inherit" });
    child.once("error", reject);
    child.once("close", (code) => resolve(code ?? 1));
  });
}

async function ask(question: string): Promise<string> {
  const prompt = readline.createInterface({ input: process.stdin, output: process.stderr });
  const answer = await prompt.question(question);
  prompt.close();
  return answer.trim();
}

function choiceLines(proposal: LimitProposal): { label: string; choice: LimitChoice }[] {
  const lines: { label: string; choice: LimitChoice }[] = [];
  for (const group of proposal.agents) {
    for (const account of group.accounts) {
      if (!account.available) continue;
      const same = group.agent === proposal.agent;
      lines.push({
        label: `${AGENT_LABEL[group.agent]} · ${account.name} · ${same ? "接续当前会话" : "接手当前会话"}`,
        choice: { agent: group.agent, accountId: account.id, target: "current", carry: true },
      });
      lines.push({
        label: `${AGENT_LABEL[group.agent]} · ${account.name} · 新建会话并带上记录`,
        choice: { agent: group.agent, accountId: account.id, target: "new", carry: true },
      });
      for (const session of proposal.sessions.filter((item) => item.agent === group.agent)) {
        lines.push({
          label: `${AGENT_LABEL[group.agent]} · ${account.name} · ${session.title || session.id}${session.open ? "" : "（历史）"}`,
          choice: { agent: group.agent, accountId: account.id, target: session.id, carry: true },
        });
      }
    }
  }
  return lines;
}

async function chooseLimit(proposal: LimitProposal, signal: AbortSignal): Promise<LimitDecision> {
  if (!process.stdin.isTTY) return { action: "cancel" };
  const lines = choiceLines(proposal);
  const suggested = proposal.suggested
    ? lines.findIndex(
        (item) =>
          item.choice.agent === proposal.suggested!.agent &&
          item.choice.accountId === proposal.suggested!.accountId &&
          item.choice.target === proposal.suggested!.target,
      )
    : 0;
  note("当前账号额度已用完。选择继续方式，直接回车使用默认项，输入 0 取消并等待额度恢复：");
  lines.forEach((item, index) => note(`  ${index + 1}. ${item.label}${index === suggested ? "（默认）" : ""}`));
  const answered = ask(`请选择 [${suggested + 1}]：`);
  const aborted = new Promise<LimitDecision>((resolve) => {
    signal.addEventListener("abort", () => resolve({ action: "timeout" }), { once: true });
  });
  const picked = await Promise.race([answered.then((text) => ({ text })), aborted]);
  if ("action" in picked) return picked;
  if (!picked.text) return suggested >= 0 ? { action: "continue", choice: lines[suggested]!.choice } : { action: "cancel" };
  if (picked.text === "0") return { action: "cancel" };
  const index = Number(picked.text) - 1;
  if (!Number.isInteger(index) || !lines[index]) return { action: "cancel" };
  return { action: "continue", choice: lines[index]!.choice };
}

export function takeOption(args: string[], name: string): { value: string | undefined; rest: string[] } {
  const rest: string[] = [];
  let value: string | undefined;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === name) value = args[++i];
    else if (args[i].startsWith(`${name}=`)) value = args[i].slice(name.length + 1);
    else rest.push(args[i]);
  }
  return { value, rest };
}

async function session(agent: Agent, argv: string[], cli?: "cursor" | "grok"): Promise<number> {
  await requireDaemon();
  const { value: account, rest: args } = takeOption(argv, "--cage-account");
  const tty = !!process.stdin.isTTY && !!process.stdout.isTTY;
  return runSessionLoop(
    request,
    { agent, cwd: process.cwd(), args, account, cli },
    {
      owner: "cli",
      exec: (run) => ssh(run.remoteCommand, tty),
      choose: (proposal, signal) => chooseLimit(proposal, signal),
      hold: (proposal) => {
        if (!proposal) return;
        const when = proposal.resetAt ? `，预计 ${new Date(proposal.resetAt).toLocaleString()} 恢复` : "";
        note(`停留在原会话，等待原账号额度恢复${when}。Ctrl+C 放弃等待。`);
      },
      pause: (ms, signal) =>
        new Promise((resolve) => {
          const timer = setTimeout(() => resolve(true), ms);
          const stop = () => {
            clearTimeout(timer);
            resolve(false);
          };
          signal?.addEventListener("abort", stop, { once: true });
          process.once("SIGINT", stop);
        }),
      note,
    },
  );
}

async function login(argv: string[]): Promise<number> {
  const { value: name, rest } = takeOption(argv, "--name");
  const kind = rest[0] ?? "";
  const grok = kind === "grok";
  const agent = (grok ? "cursor" : kind) as Agent;
  if (!grok && !isAgent(agent)) throw new Error("用法：cage login <claude|cursor|grok|codex> [--name 名称]");
  await requireDaemon();
  const status = await request("GET", "/status");
  const fallback = `账号${status.accounts.filter((item) => item.agent === agent).length + 1}`;
  const command = await request<{ account: { id: string; name: string }; remoteCommand: string }>("POST", "/login-command", {
    agent,
    name: name ?? (grok ? status.accounts.find((item) => item.agent === "cursor")?.name ?? fallback : fallback),
    cli: grok ? "grok" : undefined,
  });
  note("请在虚拟机浏览器窗口中完成登录。不要在本机浏览器打开登录链接，那样不经过网络检查。");
  await openBrowser();
  const code = await ssh(command.remoteCommand, !!process.stdin.isTTY);
  const account = await request<Status["accounts"][number]>("POST", "/accounts/usage", { id: command.account.id });
  if (grok) {
    if (code !== 0) {
      note(`Grok 登录未完成（退出码 ${code}）`);
      return 1;
    }
    out(`已为账号 ${account.name} 完成 Grok 登录`);
    return 0;
  }
  if (!account.loggedIn) {
    note(`账号 ${account.name} 未登录成功${account.usageError ? `：${account.usageError}` : ""}`);
    return 1;
  }
  out(`账号 ${account.name} 已登录${account.email ? `（${account.email}）` : ""}`);
  const all = (await request("GET", "/status")).accounts;
  const twin = all.find((item) => item.id !== account.id && item.agent === agent && item.identity && item.identity === account.identity);
  if (twin) note(`注意：与账号 ${twin.name} 是同一个登录身份，额度是共享的，不会互相切换。`);
  return 0;
}

async function accounts(argv: string[]): Promise<number> {
  const [action = "list", agent, name] = argv;
  await requireDaemon();
  let status = await request("GET", "/status");
  if (action === "usage") {
    for (const account of status.accounts) {
      await request("POST", "/accounts/usage", { id: account.id }).catch((err: Error) => note(`${account.name}：${err.message}`));
    }
    status = await request("GET", "/status");
  } else if (action === "use" || action === "remove") {
    const account = status.accounts.find((item) => item.agent === agent && item.name === name);
    if (!account) throw new Error(`找不到账号：cage accounts ${action} <claude|cursor|codex> <名称>`);
    await request("POST", `/accounts/${action}`, { id: account.id });
    status = await request("GET", "/status");
  } else if (action !== "list") {
    throw new Error("用法：cage accounts [list | usage | use <类型> <名称> | remove <类型> <名称>]");
  }
  if (status.accounts.length === 0) out("还没有账号，使用 cage login claude、cage login cursor 或 cage login codex 添加。");
  for (const account of status.accounts) {
    const usage = (account.windows ?? [])
      .map((w) => `${({ "5h": "5小时", "7d": "7天", cycle: "本周期", auto: "自有模型", api: "其他模型" } as Record<string, string>)[w.name] ?? w.name} ${Math.round(w.used)}%`)
      .join(" · ");
    const flags = [
      account.loggedIn ? "" : "未登录",
      account.cooling ? `冷却至 ${new Date(account.cooldownUntil!).toLocaleString()}` : "",
      account.usageError ? `查询失败：${account.usageError}` : "",
    ].filter(Boolean);
    out(`${account.current ? "*" : " "} ${account.agent.padEnd(6)} ${account.name}  ${account.email ?? ""} ${usage} ${flags.join("，")}`.trimEnd());
  }
  return 0;
}

async function applyConfig(patch: Partial<Config>): Promise<Config> {
  if (await daemonAlive()) return request<Config>("PUT", "/config", patch);
  ensureDirs();
  const current = loadConfig();
  const next = {
    ...current,
    ...patch,
    vm: { ...current.vm, ...patch.vm },
    exitRule: { ...current.exitRule, ...patch.exitRule },
    hostBridge: { ...current.hostBridge, ...patch.hostBridge },
  };
  next.workspaces = resolveShareList(next.workspaces, current.workspaces, checkWorkspace);
  next.shareRoots = resolveShareList(next.shareRoots ?? [], current.shareRoots ?? [], checkWorkspace);
  next.dependencies = resolveShareList(next.dependencies ?? [], current.dependencies ?? [], checkDependency);
  saveConfig(next);
  return next;
}

async function shareChangeNote(message: string): Promise<void> {
  out(message);
  if (!(await daemonAlive())) return;
  const status = await request<Status>("GET", "/status");
  if (status.vm.needsRestart) note("虚拟机正在运行，配置保存后会自动重启。");
}

async function workspace(argv: string[]): Promise<number> {
  const [action = "list", dir] = argv;
  ensureDirs();
  const config = loadConfig();
  if (action === "root") return workspaceRoot(argv.slice(1), config);
  if (action === "add") {
    const real = checkWorkspace(dir ?? process.cwd());
    await applyConfig({ workspaces: [...new Set([...config.workspaces, real])] });
    await shareChangeNote(`已添加 ${real}。`);
  } else if (action === "remove") {
    const target = path.resolve(dir ?? process.cwd());
    const real = fs.existsSync(target) ? fs.realpathSync(target) : target;
    await applyConfig({ workspaces: config.workspaces.filter((item) => item !== real) });
    await shareChangeNote(`已移除 ${real}。`);
  } else if (action === "list") {
    for (const item of config.workspaces) out(item);
    if (config.workspaces.length === 0) out("还没有共享目录，使用 cage workspace add <目录> 添加。");
  } else {
    throw new Error("用法：cage workspace [list | add [目录] | remove <目录> | root [list | add [目录] | remove <目录>]]");
  }
  return 0;
}

async function workspaceRoot(argv: string[], config: Config): Promise<number> {
  const [action = "list", dir] = argv;
  const roots = config.shareRoots ?? [];
  if (action === "add") {
    const real = checkWorkspace(dir ?? process.cwd());
    await applyConfig({ shareRoots: [...new Set([...roots, real])] });
    await shareChangeNote(`已添加共享根目录 ${real}。`);
  } else if (action === "remove") {
    const target = path.resolve(dir ?? process.cwd());
    const real = fs.existsSync(target) ? fs.realpathSync(target) : target;
    await applyConfig({ shareRoots: roots.filter((item) => item !== real) });
    await shareChangeNote(`已移除共享根目录 ${real}。`);
  } else if (action === "list") {
    for (const item of roots) out(item);
    if (roots.length === 0) out("还没有共享根目录，使用 cage workspace root add <目录> 添加。");
  } else {
    throw new Error("用法：cage workspace root [list | add [目录] | remove <目录>]");
  }
  return 0;
}

async function dependency(argv: string[]): Promise<number> {
  const [action = "list", dir] = argv;
  ensureDirs();
  const config = loadConfig();
  const current = config.dependencies ?? [];
  if (action === "add") {
    const real = checkDependency(dir ?? process.cwd());
    await applyConfig({ dependencies: [...new Set([...current, real])] });
    out(`已添加依赖目录 ${real}。`);
  } else if (action === "add-common") {
    const extra = suggestedDependencies().filter((item) => !current.includes(item));
    await applyConfig({ dependencies: [...new Set([...current, ...extra])] });
    if (extra.length === 0) out("常见依赖目录都已添加，或本机还没有这些缓存。");
    else out(`已添加：\n${extra.join("\n")}`);
  } else if (action === "remove") {
    const target = path.resolve(dir ?? process.cwd());
    const real = fs.existsSync(target) ? fs.realpathSync(target) : target;
    await applyConfig({ dependencies: current.filter((item) => item !== real) });
    out(`已移除 ${real}。`);
  } else if (action === "list") {
    for (const item of current) out(item);
    if (current.length === 0) out("还没有依赖目录，使用 cage dep add <目录> 或 cage dep add-common 添加。");
  } else {
    throw new Error("用法：cage dep [list | add [目录] | add-common | remove <目录>]");
  }
  return 0;
}

export function configPatch(argv: string[]): Partial<Config> {
  const [key, value, extra] = argv;
  if (key === "upstream" && value === "system") return { upstream: { mode: "system", bindAddress: extra } };
  if (key === "upstream" && value === "proxy" && extra) return { upstream: { mode: "proxy", url: extra } };
  if (key === "upstream" && value === "system-proxy") return { upstream: { mode: "system-proxy" } };
  if (key === "switch" && (value === "ask" || value === "off" || value === "auto")) {
    return { switchMode: value === "off" ? "off" : "ask" };
  }
  if (key === "handoff" && value) return { handoffOrder: value.split(",").map((item) => item.trim()) as Config["handoffOrder"] };
  if (key === "ports" && (value === "on" || value === "off")) return { forwardPorts: value === "on" };
  if (key === "vm" && value === "cpus" && extra) return { vm: { cpus: Number(extra) } as Config["vm"] };
  if (key === "vm" && value === "memory" && extra) {
    const memoryGiB = Number(extra);
    if (!Number.isInteger(memoryGiB)) throw new Error("虚拟机内存应为整数 G");
    return { vm: { memoryMiB: memoryGiB * 1024 } as Config["vm"] };
  }
  if (key === "vm" && value === "disk" && extra) {
    const diskGiB = Number(extra);
    if (!Number.isInteger(diskGiB)) throw new Error("虚拟机硬盘应为整数 G");
    return { vm: { diskGiB } as Config["vm"] };
  }
  if (key === "vm" && value === "swap" && extra) {
    const swapGiB = Number(extra);
    if (!Number.isInteger(swapGiB)) throw new Error("虚拟机交换区应为整数 G");
    return { vm: { swapGiB } as Config["vm"] };
  }
  if (key === "exit" && value === "rebind") return { exitRule: { ip: "", countryCode: "", region: "", city: "" } as Config["exitRule"] };
  if (key === "exit" && value) {
    const scope = (extra ?? (value === "static" ? "any" : "country")) as Config["exitRule"]["scope"];
    return { exitRule: { mode: value as "static", scope, ip: "", countryCode: "", region: "", city: "" } };
  }
  throw new Error("无法识别的配置项，执行 cage help 查看用法");
}

const BRIDGE_SWITCHES: Record<string, "adb" | "emulators" | "ios" | "docker" | "hostBuild"> = {
  adb: "adb",
  emulators: "emulators",
  ios: "ios",
  docker: "docker",
  "host-build": "hostBuild",
};

export function bridgePatch(argv: string[], current: HostBridgeConfig): Partial<Config> {
  const [, key = "", value] = argv;
  const flag = Object.hasOwn(BRIDGE_SWITCHES, key) ? BRIDGE_SWITCHES[key] : undefined;
  if (flag && (value === "on" || value === "off")) return { hostBridge: { ...current, [flag]: value === "on" } };
  throw new Error("用法：cage config bridge adb|emulators|ios|docker|host-build on|off");
}

async function devices(): Promise<number> {
  ensureDirs();
  const bridge = loadConfig().hostBridge;
  const flag = (value: boolean) => (value ? "开启" : "关闭");
  out(
    `Android 设备：${flag(bridge.adb)}  iOS 模拟器：${flag(bridge.ios)}  Docker：${flag(bridge.docker)}  在 Mac 上编译和安装：${flag(bridge.hostBuild)}`,
  );
  if (!(await daemonAlive())) {
    out("cagee 未运行，执行 cage up 后可查看设备和容器列表。");
    return 0;
  }
  const info = await request<BridgeInfo>("GET", "/bridge/info");
  out("\nAndroid 设备：");
  if (!bridge.adb && !bridge.hostBuild) out("  未开启（cage config bridge adb on）");
  if (info.adb.error) out(`  ${info.adb.error}`);
  for (const item of info.adb.devices) out(`  ${item.serial}  ${item.model}  ${item.state}`);
  out("\n容器：");
  if (!bridge.docker) out("  未开启（cage config bridge docker on）");
  if (info.docker.error) out(`  ${info.docker.error}`);
  for (const item of info.docker.containers) {
    const access = item.state === "running" && item.ports.length > 0 ? "已接入端口" : item.owned ? "虚拟机创建" : "";
    out(`  ${item.name}  ${item.state}  ${item.ports.join(",")}  ${access}`.trimEnd());
  }
  for (const [name, install] of Object.entries((await request("GET", "/status")).vm.extras)) {
    out(`\n${name} 安装：${install.state} ${install.message}`);
  }
  return 0;
}

async function config(argv: string[]): Promise<number> {
  ensureDirs();
  if (argv.length === 0 || argv[0] === "show") out(JSON.stringify(loadConfig(), null, 2));
  else {
    await applyConfig(argv[0] === "bridge" ? bridgePatch(argv, loadConfig().hostBridge) : configPatch(argv));
    out("已保存");
    if ((argv[0] === "vm" || argv[0] === "bridge" || argv[0] === "workspace" || argv[0] === "dep") && (await daemonAlive())) {
      const status = await request<Status>("GET", "/status");
      if (status.vm.needsRestart) note("虚拟机正在运行，配置保存后会自动重启。");
    }
  }
  return 0;
}

async function daemon(): Promise<number> {
  const server = await startDaemonServer(
    () => new Daemon(),
    () => process.exit(0),
  );
  if (!server) {
    note("守护进程已在运行");
    return 0;
  }
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.on(signal, () => void server.shutdown());
  return new Promise(() => undefined);
}

export async function main(argv: string[]): Promise<number> {
  const [command = "help", ...rest] = argv;
  switch (command) {
    case "claude":
    case "cursor":
    case "codex":
      return session(command, rest);
    case "grok":
      return session("cursor", rest, "grok");
    case "login":
      return login(rest);
    case "accounts":
      return accounts(rest);
    case "workspace":
      return workspace(rest);
    case "dep":
    case "dependency":
      return dependency(rest);
    case "config":
      return config(rest);
    case "devices":
      return devices();
    case "ports": {
      await requireDaemon();
      printPorts(await request("GET", "/status"));
      return 0;
    }
    case "up":
    case "resume": {
      await ensureDaemon();
      const status = await follow("/up");
      printStatus(status);
      return status.phase === "ready" ? 0 : 1;
    }
    case "check": {
      await requireDaemon();
      const status = await follow("/check");
      printStatus(status);
      return status.phase === "ready" ? 0 : 1;
    }
    case "status": {
      if (!(await daemonAlive())) {
        out("cagee 未运行");
        return 1;
      }
      const status = await request("GET", "/status");
      if (rest.includes("--json")) out(JSON.stringify(status, null, 2));
      else printStatus(status);
      return 0;
    }
    case "pause":
      await requireDaemon();
      await request("POST", "/pause");
      out("网络已暂停");
      return 0;
    case "stop":
      if (await daemonAlive()) await request("POST", "/down");
      out("虚拟机已停止");
      return 0;
    case "shutdown":
      if (await daemonAlive()) await request("POST", "/shutdown");
      return 0;
    case "browser":
      await openBrowser();
      return 0;
    case "daemon":
      return daemon();
    case "context":
      ensureDirs();
      out(sessionContext(loadConfig()));
      return 0;
    case "help":
    case "--help":
    case "-h":
      process.stdout.write(HELP);
      return 0;
    default:
      process.stderr.write(HELP);
      return 2;
  }
}

if (require.main === module) {
  main(process.argv.slice(2)).then(
    (code) => (process.exitCode = code),
    (err: Error) => {
      note(err.message);
      process.exitCode = 1;
    },
  );
}
