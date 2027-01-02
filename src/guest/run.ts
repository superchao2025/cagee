// 在虚拟机内启动并监督 claude / cursor / codex；额度耗尽时以 75 退出，交给宿主换账号续接。
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import tty from "node:tty";
import { parseArgs, stripVTControlCharacters } from "node:util";
import {
  applyContext,
  bridgeEnv,
  claudeUsage,
  codexUsage,
  QUOTA_RESUME_PROMPT,
  cursorUsage,
  exhausted,
  grokUsage,
  LIB,
  NODE,
  prepareEnv,
  readJson,
  root,
  seedClaude,
  trustClaudeDirs,
  trustCodexDirs,
  writeJson,
  type Agent,
} from "./common";
import { acpCommand } from "./acp";
import { isCursorCli, prepareCursorEnv, resolveCursorLaunch, type CursorDialect, type CursorLaunch } from "./cursorCli";
import { exportHandoff, handoffDir, handoffFile, handoffPrompt, handoffSize } from "./handoff";
import type { SessionState } from "./hook";
import { enableCursorServers, syncFromPayload } from "./mcp";

export const EXIT_RATE_LIMIT = 75;
export { CONTINUE_PROMPT } from "./common";

const SUBCOMMANDS: Record<Agent, string[]> = {
  claude: ["agents", "auth", "config", "doctor", "install", "mcp", "plugin", "setup-token", "update", "upgrade"],
  cursor: [
    "about", "create-chat", "generate-rule", "help", "install-shell-integration", "login", "logout", "ls", "mcp", "models",
    "status", "uninstall-shell-integration", "update", "upgrade", "whoami",
  ],
  codex: [
    "exec", "e", "review", "login", "logout", "mcp", "mcp-server", "app-server", "app", "completion", "update", "doctor",
    "sandbox", "debug", "apply", "a", "resume", "archive", "delete", "unarchive", "fork", "cloud", "features", "help",
  ],
};
const SESSION_FLAGS = ["--resume", "-r", "--continue", "-c", "--session-id", "-s", "--fork", "--from-pr", "resume"];
/** 续接时保留的参数：值表示该参数是否带一个值。 */
const KEEP_ON_RESUME: Record<Agent | "grok", Record<string, boolean>> = {
  claude: {
    "--model": true, "--permission-mode": true, "--dangerously-skip-permissions": false, "--add-dir": true, "--settings": true,
    "--mcp-config": true, "--allowedTools": true, "--disallowedTools": true, "--verbose": false, "-p": false, "--print": false,
    "--output-format": true, "--effort": true,
  },
  cursor: {
    "--model": true, "--mode": true, "-f": false, "--force": false, "--yolo": false, "--trust": false, "--approve-mcps": false,
    "-p": false, "--print": false, "--output-format": true, "--sandbox": true, "--workspace": true, "--add-dir": true,
    "--plan": false,
  },
  grok: {
    "--model": true, "-m": true, "--mode": true, "--permission-mode": true, "-f": false, "--force": false, "--yolo": false,
    "--always-approve": false, "-p": false, "--print": false, "--single": false, "--output-format": true, "--sandbox": true,
    "--workspace": true, "--plan": false,
  },
  codex: {
    "-m": true, "--model": true, "-s": true, "--sandbox": true, "-a": true, "--ask-for-approval": true,
    "--add-dir": true, "-c": true, "--config": true, "--search": false, "--dangerously-bypass-approvals-and-sandbox": false,
  },
};
export const CURSOR_LIMIT =
  /(usage limit|you'?ve hit your|out of (usage|requests)|spend limit|upgrade your plan to continue|rate limit exceeded)/i;
export const CODEX_LIMIT =
  /(hit your usage limit|usage limit|rate limit|try again at|purchase more credits)/i;

const binaryOf = (agent: Agent) => (agent === "claude" ? "claude" : agent === "cursor" ? "agent" : "codex");

export function hasSessionFlag(args: string[]): boolean {
  return args.some((a) => SESSION_FLAGS.includes(a) || a.startsWith("--resume=") || a.startsWith("--session-id="));
}

export function mountedDependencies(): string[] {
  return readJson<string[]>(path.join(root(), "dependencies.json"), []).filter((dir) => typeof dir === "string" && dir.startsWith("/"));
}

/** 让 Claude / Cursor 能读取项目目录之外的基础依赖。 */
export function withDependencyDirs(command: string[], dirs: string[]): string[] {
  if (!command.length || !dirs.length) return command;
  return [command[0], ...dirs.flatMap((dir) => ["--add-dir", dir]), ...command.slice(1)];
}

const CODEX_VALUE_FLAGS = new Set([
  "-c", "--config", "--enable", "--disable", "--remote", "--remote-auth-token-env", "--env",
  "-i", "--image", "-m", "--model", "--local-provider", "-p", "--profile", "-s", "--sandbox",
  "-a", "--ask-for-approval", "--add-dir", "--output-format",
]);

/** 判断当前 Codex 命令是不是在续接已有会话。 */
export function commandUsesCodexResume(command: string[]): boolean {
  if (command[0] !== "codex") return false;
  for (let i = 1; i < command.length; i++) {
    const arg = command[i];
    if (arg === "resume") return true;
    if (arg === "exec" || arg === "e") continue;
    if (arg.startsWith("-")) {
      const name = arg.split("=", 1)[0];
      if (!arg.includes("=") && CODEX_VALUE_FLAGS.has(name) && i + 1 < command.length) i++;
      continue;
    }
    return false;
  }
  return false;
}

export function stripAddDir(command: string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < command.length; i++) {
    const arg = command[i];
    if (arg === "--add-dir") {
      i++;
      continue;
    }
    if (arg.startsWith("--add-dir=")) continue;
    out.push(arg);
  }
  return out;
}

const CURSOR_VALUE_FLAGS = new Set([
  "--add-dir", "--model", "-m", "--mode", "--permission-mode", "--output-format", "--sandbox", "--workspace",
  "--resume", "-r", "--session-id", "-s", "--fork",
]);

/** 判断当前 Cursor / Grok 命令是不是在续接已有会话。 */
export function commandUsesCursorResume(command: string[]): boolean {
  if (!command.length) return false;
  for (let i = 1; i < command.length; i++) {
    const arg = command[i];
    if (arg === "--resume" || arg === "-r" || arg === "--continue" || arg === "-c" || arg === "--fork" || arg === "resume") return true;
    if (arg.startsWith("--resume=") || arg.startsWith("--fork=")) return true;
    if (arg.startsWith("-")) {
      const name = arg.split("=", 1)[0];
      if (!arg.includes("=") && CURSOR_VALUE_FLAGS.has(name) && i + 1 < command.length) i++;
      continue;
    }
    return false;
  }
  return false;
}

/**
 * Grok 续接时拒绝 --add-dir。省略后由原会话自己恢复工作目录。
 */
export function grokOmitsAddDirOnResume(command: string[], dialect: CursorDialect): boolean {
  return dialect === "grok" && commandUsesCursorResume(command);
}

/**
 * Codex 0.178 起续接会拒绝 --add-dir，即使目录已经在原会话里。
 * 省略后由 Codex 恢复当初保存的工作目录。读不到版本时按新版本处理。
 */
export function codexOmitsAddDirOnResume(versionText: string): boolean {
  const match = /(\d+)\.(\d+)(?:\.(\d+))?/.exec(versionText);
  if (!match) return true;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  return major > 0 || minor >= 178;
}

function readCodexVersion(env: NodeJS.ProcessEnv): string {
  try {
    return execFileSync("codex", ["--version"], { encoding: "utf8", timeout: 5_000, env }).trim();
  } catch {
    return "";
  }
}

export function filterResumeArgs(agent: Agent, args: string[], dialect: CursorDialect = "cursor"): string[] {
  const keep = agent === "cursor" && dialect === "grok" ? KEEP_ON_RESUME.grok : KEEP_ON_RESUME[agent];
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const name = args[i].split("=", 1)[0];
    if (!Object.hasOwn(keep, name)) continue;
    out.push(args[i]);
    if (keep[name] && !args[i].includes("=") && i + 1 < args.length) out.push(args[++i]);
  }
  return out;
}

export interface Handoff {
  prompt: string;
  /** 接手方是之前交出会话的那一方，续接它自己的原会话。 */
  existing: boolean;
}

export function buildCommand(
  agent: Agent,
  session: string,
  resume: boolean,
  args: string[],
  login = false,
  handoff?: Handoff,
  native = "",
  quotaResume = false,
  dialect: CursorDialect = "cursor",
): string[] {
  const binary = binaryOf(agent);
  const prompt = quotaResume ? QUOTA_RESUME_PROMPT : "";
  const grok = agent === "cursor" && dialect === "grok";
  if (login) {
    if (agent === "claude") return [binary, "auth", "login", "--claudeai"];
    return grok ? [binary, "login", "--oauth"] : [binary, "login"];
  }
  if (agent === "codex") return buildCodex(session, resume, args, handoff, native, prompt);
  if (handoff) {
    const flag = grok ? (handoff.existing ? "--resume" : "--session-id") : agent === "claude" && !handoff.existing ? "--session-id" : "--resume";
    return [binary, ...filterResumeArgs(agent, args, dialect), flag, session, handoff.prompt];
  }
  if (resume) {
    const command = [binary, ...filterResumeArgs(agent, args, dialect), "--resume", session];
    if (prompt) command.push(prompt);
    return command;
  }
  const informational = args.some((a) => ["--help", "-h", "--version", "-v"].includes(a));
  if ((args[0] && SUBCOMMANDS[agent].includes(args[0])) || informational || hasSessionFlag(args) || !session) {
    return [binary, ...args];
  }
  // cursor 对未知 ID 会直接建立同名会话；Grok 要用 --session-id 才能指定新会话 ID。
  const flag = agent === "claude" || grok ? "--session-id" : "--resume";
  return [binary, flag, session, ...args];
}

/** Codex 不能预先指定会话 ID；续接必须用真实 ID，拿不到就开新会话。 */
function buildCodex(
  _session: string,
  resume: boolean,
  args: string[],
  handoff: Handoff | undefined,
  native: string,
  prompt: string,
): string[] {
  const print = args[0] === "exec" || args.includes("-p") || args.includes("--print");
  const rest = filterResumeArgs("codex", args[0] === "exec" ? args.slice(1) : args.filter((item) => item !== "-p" && item !== "--print"));
  const id = native || "";
  const informational = args.some((a) => ["--help", "-h", "--version", "-v"].includes(a));
  if (!handoff && !resume && ((args[0] && SUBCOMMANDS.codex.includes(args[0])) || informational || hasSessionFlag(args))) {
    return ["codex", ...args];
  }
  if (handoff) {
    if (handoff.existing && id) return print ? ["codex", ...rest, "exec", "resume", id, handoff.prompt] : ["codex", ...rest, "resume", id, handoff.prompt];
    return print ? ["codex", ...rest, "exec", handoff.prompt] : ["codex", ...rest, handoff.prompt];
  }
  if (resume && id) {
    const command = print ? ["codex", ...rest, "exec", "resume", id] : ["codex", ...rest, "resume", id];
    if (prompt) command.push(prompt);
    return command;
  }
  if (args[0] === "exec") return ["codex", ...args];
  if (print) return ["codex", "exec", ...args.filter((item) => item !== "-p" && item !== "--print")];
  return ["codex", ...args];
}

function installHooks(env: NodeJS.ProcessEnv): void {
  const file = fs.realpathSync(path.join(env.CLAUDE_CONFIG_DIR!, "settings.json"));
  const settings = readJson<Record<string, any>>(file, {});
  const command = `${NODE} ${LIB}/hook.js`;
  settings.hooks ??= {};
  for (const event of ["SessionStart", "UserPromptSubmit", "Stop", "StopFailure"]) {
    const groups: { hooks?: { command?: string }[] }[] = (settings.hooks[event] ??= []);
    if (!groups.some((g) => g.hooks?.some((h) => h.command === command))) {
      groups.push({ hooks: [{ type: "command", command } as { command: string }] });
    }
  }
  const current: string = settings.statusLine?.command ?? "";
  if (!current || current.includes(`${LIB}/hook.js`)) settings.statusLine = { type: "command", command: `${command} statusline` };
  writeJson(file, settings);
}

const quote = (value: string) => `'${value.replace(/'/g, `'\\''`)}'`;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** 虚拟机重启后 PID 会从头分配，上次留下的同名 FIFO 必须先清掉。当前进程号只属于自己。 */
export function prepareRunFifo(fifo: string): void {
  fs.mkdirSync(path.dirname(fifo), { recursive: true, mode: 0o700 });
  fs.rmSync(fifo, { force: true });
  execFileSync("mkfifo", ["-m", "600", fifo]);
}

/** 清掉已经没有对应进程的残留 FIFO，避免目录里越积越多。 */
export function cleanupDeadFifos(dir: string): void {
  let names: string[] = [];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return;
  }
  for (const name of names) {
    const match = /^(\d+)\.fifo$/.exec(name);
    if (!match) continue;
    const pid = Number(match[1]);
    try {
      process.kill(pid, 0);
    } catch {
      fs.rmSync(path.join(dir, name), { force: true });
    }
  }
}

class Supervisor {
  limit: { resetAt: number | null } | null = null;
  private outputHit = false;
  private child: ChildProcess | undefined;
  private finished = false;
  private checkedAt = 0;

  constructor(
    private agent: Agent,
    private env: NodeJS.ProcessEnv,
    private command: string[],
    private dialect: CursorDialect = "cursor",
  ) {}

  state(): SessionState {
    return this.env.CAGE_SESSION_FILE ? readJson<SessionState>(this.env.CAGE_SESSION_FILE, {}) : {};
  }

  signalled(): boolean {
    return this.agent === "claude" ? !!this.state().rateLimitedAt : this.outputHit;
  }

  /** 只有额度确认耗尽才算限流；过载、短时 429 和鉴权错误不切换。 */
  async confirm(force = false): Promise<{ resetAt: number | null } | null> {
    if (!force && Date.now() - this.checkedAt < 60_000) return this.limit;
    this.checkedAt = Date.now();
    let windows;
    try {
      windows = await (this.agent === "claude"
        ? claudeUsage(this.env)
        : this.agent === "codex"
          ? codexUsage(this.env)
          : this.dialect === "grok"
            ? grokUsage(this.env)
            : cursorUsage(this.env));
    } catch {
      const state = this.state();
      windows = Date.now() - (state.observedAt ?? 0) < 900_000 ? (state.windows ?? []) : [];
    }
    const result = exhausted(windows);
    this.limit = result.full ? { resetAt: result.resetAt } : null;
    return this.limit;
  }

  private scan(text: string): void {
    const textPlain = stripVTControlCharacters(text);
    if (this.agent === "codex" ? CODEX_LIMIT.test(textPlain) : CURSOR_LIMIT.test(textPlain)) this.outputHit = true;
  }

  private async watch(): Promise<void> {
    while (!this.finished) {
      await sleep(2_000);
      if (this.finished || !this.signalled() || !(await this.confirm())) continue;
      process.stderr.write("\r\n[cagemate] 当前账号额度已用完，等待处理……\r\n");
      await sleep(1_000);
      this.child?.kill("SIGTERM");
      setTimeout(() => this.child?.kill("SIGKILL"), 6_000).unref();
      return;
    }
  }

  private wait(child: ChildProcess): Promise<number> {
    this.child = child;
    void this.watch();
    return new Promise((resolve, reject) => {
      child.once("error", reject);
      child.once("close", (code, signal) => {
        this.finished = true;
        resolve(code ?? (signal ? 143 : 1));
      });
    });
  }

  /** claude：直接继承终端。 */
  runInherit(): Promise<number> {
    return this.wait(spawn(this.command[0], this.command.slice(1), { env: this.env, stdio: "inherit" }));
  }

  /** cursor 交互模式：经 util-linux script 分配 PTY，同时从 FIFO 观察输出中的限流提示。 */
  runScript(): Promise<number> {
    const fifo = path.join(root(), "runs", `${process.pid}.fifo`);
    prepareRunFifo(fifo);
    let tail = "";
    const reader = fs.createReadStream(fifo, { encoding: "utf8" });
    reader.on("data", (chunk) => {
      tail = (tail + String(chunk)).slice(-4096);
      this.scan(tail);
    });
    reader.on("error", () => undefined);
    const command = this.command.map(quote).join(" ");
    const child = spawn("script", ["-qfe", "--log-out", fifo, "-c", command], { env: this.env, stdio: "inherit" });
    return this.wait(child).finally(() => fs.rmSync(fifo, { force: true }));
  }

  /** 非终端的 cursor：透传并检查输出。 */
  runCapture(): Promise<number> {
    const child = spawn(this.command[0], this.command.slice(1), { env: this.env, stdio: ["inherit", "pipe", "pipe"] });
    let tail = "";
    child.stdout!.pipe(process.stdout);
    child.stderr!.on("data", (chunk: Buffer) => {
      process.stderr.write(chunk);
      tail = (tail + chunk.toString()).slice(-4096);
      this.scan(tail);
    });
    return this.wait(child);
  }
}

function saveTerminal(): string | null {
  try {
    return execFileSync("stty", ["-g"], { stdio: ["inherit", "pipe", "ignore"] }).toString().trim();
  } catch {
    return null;
  }
}

/** Claude Code 和 Cursor 读虚拟机里的固定位置；Codex 和 Grok 只认各自的用户级文件。 */
function writeContext(agent: Agent, env: NodeJS.ProcessEnv, dialect?: CursorDialect): void {
  const target =
    agent === "codex"
      ? path.join(env.CODEX_HOME!, "AGENTS.md")
      : dialect === "grok"
        ? path.join(env.GROK_HOME || path.join(os.homedir(), ".grok"), "AGENTS.md")
        : undefined;
  if (!target) return;
  const source = "/etc/cagee/context.md";
  applyContext(target, fs.existsSync(source) ? fs.readFileSync(source, "utf8") : "");
}

/** 新账号的配置目录是刚建的，启动前补写一次 MCP 配置。输出只进 stderr，ACP 的 stdout 不能混入别的内容。 */
function syncMcpConfig(env: NodeJS.ProcessEnv, cursorLaunch?: CursorLaunch): void {
  try {
    const failed = syncFromPayload();
    if (failed.length) process.stderr.write(`[cagemate] 这些配置文件解析不了，MCP 服务没有写入：${failed.join("、")}\n`);
  } catch (err) {
    process.stderr.write(`[cagemate] MCP 配置写入失败：${(err as Error).message}\n`);
  }
  if (cursorLaunch?.dialect === "cursor") enableCursorServers(cursorLaunch.binary, env);
}

/** 对话页：stdin/stdout 原样交给 agent 走 ACP，不加任何终端参数。 */
async function runAcp(
  agent: Agent,
  env: NodeJS.ProcessEnv,
  account: string,
  seedFrom: string,
  cursorLaunch: CursorLaunch | undefined,
  deps: string[],
): Promise<number> {
  const dialect = cursorLaunch?.dialect ?? "cursor";
  writeContext(agent, env, cursorLaunch?.dialect);
  // 换号或交接时生成的历史文件在项目目录之外，一并信任。
  const trusted = [...deps, process.cwd(), handoffDir()];
  if (agent === "claude") {
    seedClaude(seedFrom, account, process.cwd());
    trustClaudeDirs(account, trusted);
  }
  if (agent === "codex") trustCodexDirs(trusted);
  syncMcpConfig(env, cursorLaunch);
  const launch = acpCommand(agent, dialect, env);
  if (cursorLaunch) launch.command[0] = cursorLaunch.binary;
  const supervisor = new Supervisor(agent, { ...env, ...launch.env }, launch.command, dialect);
  try {
    return await supervisor.runInherit();
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    process.stderr.write(`[cagemate] 虚拟机内找不到 ${launch.command[0]}\n`);
    return 127;
  }
}

async function main(): Promise<number> {
  const { values } = parseArgs({
    options: {
      agent: { type: "string" },
      account: { type: "string" },
      "account-name": { type: "string", default: "" },
      session: { type: "string", default: "" },
      run: { type: "string", default: "" },
      "seed-from": { type: "string", default: "" },
      "handoff-from": { type: "string", default: "" },
      "handoff-resume": { type: "boolean", default: false },
      "handoff-incremental": { type: "boolean", default: false },
      "handoff-chain": { type: "string", default: "" },
      "handoff-offset": { type: "string", default: "0" },
      native: { type: "string", default: "" },
      "on-limit": { type: "string", default: "off" },
      "resume-quota": { type: "boolean", default: false },
      resume: { type: "boolean", default: false },
      login: { type: "boolean", default: false },
      cli: { type: "string", default: "cursor" },
      args: { type: "string", default: "" },
      acp: { type: "boolean", default: false },
    },
  });
  const agent = values.agent as Agent;
  const args = values.args ? (JSON.parse(Buffer.from(values.args, "base64").toString("utf8")) as string[]) : [];
  const env = prepareEnv(agent, values.account!);
  env.CAGE_ACCOUNT_NAME = values["account-name"];
  const preferred = isCursorCli(values.cli ?? "") ? (values.cli as CursorDialect) : "cursor";
  const cursorLaunch = agent === "cursor" ? resolveCursorLaunch(env, undefined, preferred) : undefined;
  if (cursorLaunch) prepareCursorEnv(env, values.account!, cursorLaunch.dialect);
  if (values.login) env.CAGE_FRESH = "1";
  if (values.run) env.CAGE_SESSION_FILE = path.join(root(), "runs", `${values.run}.json`);
  let handoff: Handoff | undefined;
  if (values["handoff-from"]) {
    const [from, source] = values["handoff-from"].split(":");
    try {
      const chainId = values["handoff-chain"] || values.session!;
      const file = exportHandoff(
        from as Agent,
        source,
        chainId,
        values["handoff-incremental"]!,
        Number(values["handoff-offset"] || 0),
        "/usr/local/lib/cage/catchup",
        values.session || "",
      );
      if (env.CAGE_SESSION_FILE) {
        writeJson(env.CAGE_SESSION_FILE, { ...readJson(env.CAGE_SESSION_FILE, {}), chainBytes: handoffSize(chainId) });
      }
      handoff = { prompt: handoffPrompt(from as Agent, file), existing: values["handoff-resume"]! };
    } catch (err) {
      if (env.CAGE_SESSION_FILE) writeJson(env.CAGE_SESSION_FILE, { handoffFailed: true });
      throw err;
    }
  }
  const deps = mountedDependencies();
  for (const dir of deps) {
    if (dir.endsWith("/Library/Android/sdk")) {
      env.ANDROID_HOME = dir;
      env.ANDROID_SDK_ROOT = dir;
    }
  }
  // 设备与 Docker 开关写入的变量，优先于上面的默认值。
  Object.assign(env, bridgeEnv());
  if (values.acp) return runAcp(agent, env, values.account!, values["seed-from"]!, cursorLaunch, deps);
  let command = buildCommand(
    agent,
    values.session!,
    values.resume!,
    args,
    values.login,
    handoff,
    values.native || "",
    values["resume-quota"]!,
    cursorLaunch?.dialect ?? "cursor",
  );
  if (cursorLaunch) command[0] = cursorLaunch.binary;
  if (!values.login) writeContext(agent, env, cursorLaunch?.dialect);
  if (!values.login) command = withDependencyDirs(command, deps);
  const chain = values["handoff-chain"] || values.session || "";
  // 接力过的会话以后续接时还可能要读交接文件，它在项目目录之外。
  if (chain && fs.existsSync(handoffFile(chain))) command.splice(1, 0, `--add-dir=${handoffDir()}`);
  // Codex 0.178+ 续接时再传 --add-dir 会直接退出；原会话保存过的目录会自行恢复。
  if (agent === "codex" && commandUsesCodexResume(command) && codexOmitsAddDirOnResume(readCodexVersion(env))) {
    command = stripAddDir(command);
  }
  // Grok 续接同样拒绝 --add-dir；Cursor CLI 仍可在续接时带上依赖目录。
  if (agent === "cursor" && grokOmitsAddDirOnResume(command, cursorLaunch?.dialect ?? "cursor")) {
    command = stripAddDir(command);
  }
  if (agent === "claude" && !values.login) {
    installHooks(env);
    seedClaude(values["seed-from"]!, values.account!, process.cwd());
    const trusted = [...deps, process.cwd()];
    if (chain && fs.existsSync(handoffFile(chain))) trusted.push(handoffDir());
    trustClaudeDirs(values.account!, trusted);
  }
  if (agent === "codex" && !values.login) {
    const trusted = [...deps, process.cwd()];
    if (chain && fs.existsSync(handoffFile(chain))) trusted.push(handoffDir());
    trustCodexDirs(trusted);
  }
  if (!values.login) syncMcpConfig(env, cursorLaunch);

  const supervisor = new Supervisor(agent, env, command, cursorLaunch?.dialect ?? "cursor");
  cleanupDeadFifos(path.join(root(), "runs"));
  // 用 isatty 而不是 process.stdin，避免父进程与子进程争抢终端输入。
  const interactive = tty.isatty(0) && tty.isatty(1);
  const saved = interactive ? saveTerminal() : null;
  process.on("SIGINT", () => undefined);
  let code: number;
  try {
    if (agent === "claude" || values.login) code = await supervisor.runInherit();
    else if (interactive) code = await supervisor.runScript();
    else code = await supervisor.runCapture();
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    process.stderr.write(`虚拟机内尚未安装 ${command[0]}，请运行 cagemate up 完成安装\n`);
    return 127;
  } finally {
    if (saved) execFileSync("stty", [saved], { stdio: ["inherit", "ignore", "ignore"] });
  }

  if (values.run) {
    const spent = exhausted(supervisor.state().windows ?? []);
    // 限流标记可能已被后续 hook 清掉；CLI 被信号结束时退出码是 143，仍要按额度耗尽处理。
    if (supervisor.signalled() || spent.full || code !== 0) {
      const limit = supervisor.limit ?? (await supervisor.confirm(true)) ?? (spent.full ? { resetAt: spent.resetAt } : null);
      if (limit) {
        // 先存光标再退出备用屏幕：本来就在主屏幕时，光标不会被拉回左上角盖掉已有输出。
        if (interactive) process.stdout.write("\x1b7\x1b[?1049l\x1b[?25h\x1b[?2004l\x1b[<u\x1b[0m\r\n");
        writeJson(path.join(root(), "runs", `${values.run}.result.json`), {
          sessionId: supervisor.state().sessionId || values.native || values.session,
          resetAt: limit.resetAt,
        });
        return EXIT_RATE_LIMIT;
      }
    }
  }
  return code;
}

if (require.main === module) {
  main().then(
    (code) => process.exit(code),
    (err: Error) => {
      process.stderr.write(`[cagemate] ${err.message}\n`);
      process.exit(1);
    },
  );
}
