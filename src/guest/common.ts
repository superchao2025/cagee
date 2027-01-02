// 虚拟机内公共逻辑：账号目录隔离、身份与额度查询。不得引用 src/core。
import { execFile, execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const LIB = "/usr/local/lib/cage";
export const NODE = `${LIB}/node`;
export const root = () => path.join(os.homedir(), ".cage");

export const CONTINUE_PROMPT =
  "上一个账号的额度用完了，已切换账号。请检查当前进度后继续未完成的任务；不要重复执行已经完成的命令。";

export const QUOTA_RESUME_PROMPT =
  "额度已恢复。请检查当前进度后继续未完成的任务；不要重复执行已经完成的命令。";

/** 回复因网络中断时，桌面端替用户输入的提示词。 */
export const AUTO_RESUME_PROMPT = "继续";

/** 跨工具接力时首条提示词的开头；导出增量记录时靠它定位上一次交接。 */
export const HANDOFF_MARKER = "[cage-handoff]";

/** cursor 是沿用下来的内部名，实际运行的是 Grok CLI。 */
export type Agent = "claude" | "cursor" | "codex";
export const AGENTS: Agent[] = ["claude", "codex", "cursor"];
export const AGENT_LABEL: Record<Agent, string> = { claude: "Claude Code", cursor: "Grok", codex: "Codex" };

const argValue = (args: string[], name: string) => {
  const index = args.findIndex((item) => item === name || item.startsWith(`${name}=`));
  if (index < 0) return undefined;
  return args[index].includes("=") ? args[index].slice(name.length + 1) : args[index + 1];
};

const wantsPrint = (args: string[]) => args.includes("-p") || args.includes("--print") || args.includes("--single") || args[0] === "exec";

const wantsPlan = (args: string[]) =>
  argValue(args, "--permission-mode") === "plan" ||
  args.includes("--plan") ||
  ["plan", "ask"].includes(argValue(args, "--mode") ?? "") ||
  argValue(args, "-s") === "read-only" ||
  argValue(args, "--sandbox") === "read-only";

/**
 * 换工具时原参数不能照搬，只映射影响行为边界的两项：非交互输出和只读的计划模式。
 * 放宽权限的参数一律不带过去。
 */
export function crossArgs(to: Agent, args: string[]): string[] {
  const out: string[] = [];
  if (wantsPrint(args)) {
    if (to === "codex") out.push("exec");
    else {
      out.push("-p");
      const format = argValue(args, "--output-format");
      if (format) out.push("--output-format", format);
      if (to === "claude" && format === "stream-json") out.push("--verbose");
    }
  }
  if (wantsPlan(args)) {
    if (to === "codex") out.push("-s", "read-only");
    else out.push("--permission-mode", "plan");
  }
  return out;
}

export interface UsageWindow {
  name: string;
  used: number;
  resetsAt?: string | number | null;
}

export interface Identity {
  identity: string;
  email: string | null;
}

const CLAUDE_UNSET = [
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "ANTHROPIC_BASE_URL",
  "CLAUDE_CODE_OAUTH_TOKEN",
  "CLAUDE_CODE_USE_BEDROCK",
  "CLAUDE_CODE_USE_VERTEX",
];
const CODEX_UNSET = ["OPENAI_API_KEY", "CODEX_API_KEY", "OPENAI_BASE_URL", "CHATGPT_BASE_URL", "CODEX_ACCESS_TOKEN"];

export function accountDir(agent: Agent, account: string): string {
  if (!AGENTS.includes(agent) || !/^[A-Za-z0-9_-]+$/.test(account)) throw new Error("账号参数无效");
  return path.join(root(), "accounts", agent, account);
}

export function readJson<T>(file: string, fallback: T): T {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8")) as T;
  } catch {
    return fallback;
  }
}

export function writeJson(file: string, value: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, file);
}

/** hook 与 statusline 会并发写同一个状态文件，用目录作互斥锁。 */
export function withLock<T>(file: string, task: () => T): T {
  const lock = `${file}.lock`;
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const deadline = Date.now() + 3_000;
  for (;;) {
    try {
      fs.mkdirSync(lock);
      break;
    } catch {
      if (Date.now() > deadline) {
        fs.rmSync(lock, { recursive: true, force: true });
        continue;
      }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
    }
  }
  try {
    return task();
  } finally {
    fs.rmSync(lock, { recursive: true, force: true });
  }
}

function lstat(file: string): fs.Stats | undefined {
  try {
    return fs.lstatSync(file);
  } catch {
    return undefined;
  }
}

/** 让各账号指向同一份会话历史。 */
export function linkShared(link: string, target: string, directory = true): void {
  if (directory) {
    fs.mkdirSync(target, { recursive: true, mode: 0o700 });
  } else if (!fs.existsSync(target)) {
    writeJson(target, {});
  }
  const current = lstat(link);
  if (current?.isSymbolicLink()) return;
  if (current) {
    // CLI 可能已建立真实文件：合并目录内容后替换为链接。
    if (directory) {
      fs.cpSync(link, target, { recursive: true, force: false, errorOnExist: false });
      fs.rmSync(link, { recursive: true, force: true });
    } else {
      fs.renameSync(link, `${link}.bak`);
    }
  }
  fs.mkdirSync(path.dirname(link), { recursive: true, mode: 0o700 });
  fs.symlinkSync(target, link);
}

// 改名前写进虚拟机的是 cagee 标记，一并识别，避免留下两份说明。
const CONTEXT_BLOCK = /<!-- (?:Cagemate|cagee):begin -->[\s\S]*?<!-- (?:Cagemate|cagee):end -->\n?/g;

/** 把 Cagemate 的会话说明写进工具的用户级提示词文件，保留用户自己的内容。 */
export function applyContext(file: string, context: string): void {
  const current = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
  const own = current.replace(CONTEXT_BLOCK, "").trimEnd();
  const block = context.trim() ? `<!-- Cagemate:begin -->\n${context.trim()}\n<!-- Cagemate:end -->` : "";
  const text = [own, block].filter(Boolean).join("\n\n");
  const next = text ? `${text}\n` : "";
  if (next === current) return;
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.writeFileSync(file, next, { mode: 0o600 });
}

/** 设备与 Docker 开关写在 /etc/cagee/env.d 里的环境变量。 */
export function bridgeEnv(dir = "/etc/cagee/env.d"): Record<string, string> {
  let names: string[];
  try {
    names = fs.readdirSync(dir).filter((name) => name.endsWith(".env")).sort();
  } catch {
    return {};
  }
  const out: Record<string, string> = {};
  for (const name of names) {
    for (const line of fs.readFileSync(path.join(dir, name), "utf8").split("\n")) {
      const match = /^([A-Z_][A-Z0-9_]*)=(.*)$/.exec(line);
      if (match) out[match[1]!] = match[2]!;
    }
  }
  return out;
}

export function prepareEnv(agent: Agent, account: string, base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...base };
  const home = accountDir(agent, account);
  env.CAGE_ACCOUNT = account;
  env.BROWSER = "/usr/local/bin/cage-open";
  env.PATH = `${path.join(os.homedir(), ".local/bin")}:${env.PATH || "/usr/local/bin:/usr/bin:/bin"}`;
  const shared = path.join(root(), "shared", agent);
  const config = path.join(home, "config");
  fs.mkdirSync(config, { recursive: true, mode: 0o700 });
  if (agent === "claude") {
    for (const name of ["projects", "file-history", "todos", "commands", "agents", "skills"]) {
      linkShared(path.join(config, name), path.join(shared, name));
    }
    linkShared(path.join(config, "settings.json"), path.join(shared, "settings.json"), false);
    for (const name of CLAUDE_UNSET) delete env[name];
    env.CLAUDE_CONFIG_DIR = config;
    env.DISABLE_AUTOUPDATER = "1";
  } else if (agent === "cursor") {
    const xdg = path.join(home, "xdg");
    fs.mkdirSync(xdg, { recursive: true, mode: 0o700 });
    linkShared(path.join(config, "chats"), path.join(shared, "chats"));
    delete env.CURSOR_API_KEY;
    delete env.CURSOR_AUTH_TOKEN;
    env.XDG_CONFIG_HOME = xdg;
    env.CURSOR_CONFIG_DIR = config;
  } else {
    // 凭据留在账号目录；会话记录、索引和用户配置在各账号之间共享。
    for (const name of ["sessions", "archived_sessions", "sqlite"]) linkShared(path.join(config, name), path.join(shared, name));
    fs.mkdirSync(shared, { recursive: true, mode: 0o700 });
    for (const name of ["config.toml", "session_index.jsonl"]) {
      const target = path.join(shared, name);
      if (!fs.existsSync(target)) fs.writeFileSync(target, "", { mode: 0o600 });
      const link = path.join(config, name);
      const current = fs.lstatSync(link, { throwIfNoEntry: false });
      if (current && !current.isSymbolicLink()) {
        fs.appendFileSync(target, fs.readFileSync(link));
        fs.rmSync(link, { force: true });
      }
      if (!fs.lstatSync(link, { throwIfNoEntry: false })) fs.symlinkSync(target, link);
    }
    for (const name of CODEX_UNSET) delete env[name];
    env.CODEX_HOME = config;
    env.CODEX_SQLITE_HOME = path.join(shared, "sqlite");
  }
  return env;
}

const claudeStatePath = (account: string) => path.join(accountDir("claude", account), "config", ".claude.json");

type ClaudeState = Record<string, any>;

/** 换账号时带上引导与目录信任状态，避免停在首次启动界面。 */
export function seedClaude(source: string, target: string, cwd: string): void {
  const old = source ? readJson<ClaudeState>(claudeStatePath(source), {}) : {};
  const next = readJson<ClaudeState>(claudeStatePath(target), {});
  next.hasCompletedOnboarding = true;
  for (const key of ["theme", "bypassPermissionsModeAccepted", "lastOnboardingVersion"]) {
    if (key in old) next[key] ??= old[key];
  }
  next.projects ??= {};
  if (old.projects?.[cwd]?.hasTrustDialogAccepted) {
    next.projects[cwd] = { ...next.projects[cwd], hasTrustDialogAccepted: true };
  }
  writeJson(claudeStatePath(target), next);
}

function trustKeys(dir: string): string[] {
  if (!dir.startsWith("/")) return [];
  const keys = [dir];
  try {
    const real = fs.realpathSync(dir);
    if (real !== dir) keys.push(real);
  } catch {
    // 目录尚未挂上时仍按原路径记下信任，下次启动即可跳过确认。
  }
  return keys;
}

/** 预先接受目录信任，避免 --add-dir 在交互会话里停下来等人确认。 */
export function trustClaudeProject(file: string, dirs: string[]): void {
  withLock(file, () => {
    const state = readJson<ClaudeState>(file, {});
    state.projects ??= {};
    let changed = false;
    for (const dir of dirs) {
      for (const key of trustKeys(dir)) {
        const current = state.projects[key] && typeof state.projects[key] === "object" ? state.projects[key] : {};
        if (current.hasTrustDialogAccepted === true) continue;
        state.projects[key] = { ...current, hasTrustDialogAccepted: true };
        changed = true;
      }
    }
    if (changed) writeJson(file, state);
  });
}

export function trustClaudeDirs(account: string, dirs: string[]): void {
  trustClaudeProject(claudeStatePath(account), dirs);
}

/** 预先把项目标为 trusted，避免 Codex 每次启动都询问是否信任目录。 */
export function trustCodexDirs(dirs: string[]): void {
  const file = path.join(root(), "shared", "codex", "config.toml");
  // MCP 同步也会改写这个文件。
  withLock(file, () => {
    let text = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
    let changed = false;
    for (const dir of dirs) {
      if (!dir.startsWith("/")) continue;
      const header = `[projects.${JSON.stringify(dir)}]`;
      if (text.includes(header)) continue;
      text = `${text.trimEnd()}${text.trim() ? "\n\n" : ""}${header}\ntrust_level = "trusted"\n`;
      changed = true;
    }
    if (changed) fs.writeFileSync(file, text, { mode: 0o600 });
  });
}

export function capture(file: string, args: string[], env: NodeJS.ProcessEnv, options: { input?: string; cwd?: string; timeoutMs: number }): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = execFile(file, args, { env, cwd: options.cwd, timeout: options.timeoutMs, maxBuffer: 4 * 1024 * 1024 }, (err, stdout) => {
      // 部分子命令在未登录时返回非零退出码，但仍输出 JSON。
      if (err && !stdout.trim()) reject(err);
      else resolve(stdout);
    });
    child.stdin?.on("error", () => undefined);
    child.stdin?.end(options.input ?? "");
  });
}

export async function claudeIdentity(env: NodeJS.ProcessEnv): Promise<Identity | null> {
  const data = JSON.parse(await capture("claude", ["auth", "status"], env, { timeoutMs: 30_000 })) as Record<string, any>;
  if (!data.loggedIn) return null;
  const email = String(data.email ?? "").toLowerCase();
  return { identity: `${email}\n${data.orgId ?? data.orgName ?? ""}`, email };
}

export function parseClaudeUsage(data: Record<string, any>): UsageWindow[] {
  const limits = data.rate_limits ?? {};
  const windows: UsageWindow[] = [];
  for (const [key, name] of [["five_hour", "5h"], ["seven_day", "7d"]]) {
    const item = limits[key];
    if (typeof item?.utilization === "number") windows.push({ name, used: item.utilization, resetsAt: item.resets_at });
  }
  if (windows.length === 0) {
    for (const item of limits.limits ?? []) {
      const name = ({ session: "5h", weekly_all: "7d" } as Record<string, string>)[item.kind];
      if (name && typeof item.percent === "number") windows.push({ name, used: item.percent, resetsAt: item.resets_at });
    }
  }
  return windows;
}

/** 用官方 CLI 的 get_usage 控制请求查询额度，不接触 token。 */
export async function claudeUsage(env: NodeJS.ProcessEnv): Promise<UsageWindow[]> {
  const args = [
    "--setting-sources", "user", "--settings", '{"disableAllHooks":true}', "-p",
    "--input-format", "stream-json", "--verbose", "--output-format", "stream-json",
    "--no-session-persistence", "--strict-mcp-config", "--tools", "",
  ];
  const request = { type: "control_request", request_id: "quota", request: { subtype: "get_usage", skip_behaviors: true } };
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "cage-usage-"));
  try {
    const out = await capture("claude", args, env, { cwd, input: `${JSON.stringify(request)}\n`, timeoutMs: 40_000 });
    for (const line of out.split("\n")) {
      let message: Record<string, any>;
      try {
        message = JSON.parse(line) as Record<string, any>;
      } catch {
        continue;
      }
      if (message.type !== "control_response") continue;
      const response = message.response ?? {};
      if (response.request_id === "quota" && response.subtype === "success") return parseClaudeUsage(response.response ?? {});
    }
    throw new Error("CLI 没有返回额度");
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
}

function grokBinary(env: NodeJS.ProcessEnv): string {
  return env.CAGE_GROK_BIN || "grok";
}

/** `grok whoami --format json` 的结果；账号信息在 userInfo 里。 */
export function parseGrokIdentity(data: Record<string, any>): Identity | null {
  if (data.isAuthenticated !== true && data.status !== "authenticated") return null;
  const user = (data.userInfo ?? data) as Record<string, any>;
  const email = typeof user.email === "string" && user.email ? user.email.toLowerCase() : null;
  const id = user.userId ?? user.accountId ?? user.id;
  // 读不到身份时留空，免得不同账号被当成同一个人。
  return { identity: id != null && id !== "" ? `grok:${id}` : (email ?? ""), email };
}

/** Grok 的登录状态；whoami 在未登录时也会给出 JSON。查询失败时抛错，宿主沿用原来的状态。 */
export async function grokIdentity(env: NodeJS.ProcessEnv): Promise<Identity | null> {
  const out = await capture(grokBinary(env), ["whoami", "--format", "json"], env, { timeoutMs: 30_000 });
  let data: Record<string, any>;
  try {
    data = JSON.parse(out) as Record<string, any>;
  } catch {
    throw new Error(`Grok 返回的登录状态无法解析：${out.trim().slice(0, 200)}`);
  }
  return parseGrokIdentity(data);
}

function asNumber(value: unknown): number | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  const number = Number(value);
  return Number.isFinite(number) ? number : undefined;
}

/** 重置时间可能是毫秒时间戳、数字字符串或 ISO 时间。 */
function resetTime(raw: unknown): string | null {
  if (raw == null || raw === "") return null;
  const numeric = asNumber(raw);
  if (numeric !== undefined) {
    const ms = numeric < 1e12 ? numeric * 1000 : numeric;
    const date = new Date(ms);
    return Number.isNaN(date.getTime()) ? null : date.toISOString();
  }
  const stamp = Date.parse(String(raw));
  return Number.isNaN(stamp) ? null : new Date(stamp).toISOString();
}

function jwtPayload(token: string): Record<string, any> | null {
  try {
    return JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString("utf8")) as Record<string, any>;
  } catch {
    return null;
  }
}

export async function codexIdentity(env: NodeJS.ProcessEnv): Promise<Identity | null> {
  const auth = readJson<{ tokens?: { id_token?: string; account_id?: string } }>(path.join(env.CODEX_HOME!, "auth.json"), {});
  const claims = auth.tokens?.id_token ? jwtPayload(auth.tokens.id_token) : null;
  if (!claims && !auth.tokens?.account_id) return null;
  const nested = (claims?.["https://api.openai.com/auth"] ?? {}) as Record<string, any>;
  const email = String(claims?.email ?? "").toLowerCase() || null;
  const account = String(nested.chatgpt_account_id ?? auth.tokens?.account_id ?? "");
  if (!email && !account) return null;
  return { identity: `${email ?? ""}\n${account}`, email };
}

export function parseCodexUsage(data: Record<string, any>): UsageWindow[] {
  const limits = data.rateLimits ?? data;
  const windows: UsageWindow[] = [];
  for (const [key, fallback] of [
    ["primary", "5h"],
    ["secondary", "7d"],
  ] as const) {
    const item = limits[key];
    if (typeof item?.usedPercent !== "number") continue;
    const minutes = Number(item.windowDurationMins);
    const name = minutes === 300 ? "5h" : minutes === 10080 ? "7d" : fallback;
    windows.push({ name, used: item.usedPercent, resetsAt: item.resetsAt });
  }
  return windows;
}

/** 通过官方 app-server 只读查询额度，不接触 token。 */
export async function codexUsage(env: NodeJS.ProcessEnv): Promise<UsageWindow[]> {
  return parseCodexUsage(await codexRateLimits(env));
}

/** account/rateLimits/read 的原始返回，含赠送的重置次数。 */
export async function codexRateLimits(env: NodeJS.ProcessEnv): Promise<Record<string, any>> {
  const child = spawn("codex", ["-s", "read-only", "-a", "never", "app-server"], { env, stdio: ["pipe", "pipe", "ignore"] });
  const pending = new Map<number, { resolve: (value: Record<string, any>) => void; reject: (err: Error) => void }>();
  let buffer = "";
  const send = (message: unknown) => child.stdin.write(`${JSON.stringify(message)}\n`);
  const wait = (id: number) =>
    new Promise<Record<string, any>>((resolve, reject) => {
      pending.set(id, { resolve, reject });
    });
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => {
    buffer += chunk;
    for (;;) {
      const cut = buffer.indexOf("\n");
      if (cut < 0) break;
      const line = buffer.slice(0, cut);
      buffer = buffer.slice(cut + 1);
      try {
        const message = JSON.parse(line) as Record<string, any>;
        if (typeof message.id === "number" && pending.has(message.id)) {
          const job = pending.get(message.id)!;
          pending.delete(message.id);
          if (message.error) job.reject(new Error(String(message.error.message ?? "额度查询失败")));
          else job.resolve((message.result ?? {}) as Record<string, any>);
        }
      } catch {
        // 非 JSON 行忽略。
      }
    }
  });
  const timer = setTimeout(() => child.kill("SIGKILL"), 40_000);
  try {
    send({ id: 1, method: "initialize", params: { clientInfo: { name: "Cagemate", version: "0.1.0" } } });
    await wait(1);
    send({ method: "initialized", params: {} });
    send({ id: 2, method: "account/rateLimits/read", params: {} });
    return await wait(2);
  } finally {
    clearTimeout(timer);
    child.kill("SIGTERM");
  }
}

/** 在 `grok usage --json` 的结果里找带已用百分比的那一项。 */
function findGrokLimit(data: unknown, depth = 0): Record<string, any> | undefined {
  if (!data || typeof data !== "object" || depth > 3) return undefined;
  const item = data as Record<string, any>;
  if (asNumber(item.usedPercent) !== undefined) return item;
  for (const [key, value] of Object.entries(item)) {
    if (/payAsYouGo|spend|onDemand/i.test(key)) continue;
    const found = findGrokLimit(value, depth + 1);
    if (found) return found;
  }
  return undefined;
}

/** 团队统一管理、没有账单数据的账号没有额度周期。 */
export function parseGrokUsage(data: Record<string, any>): UsageWindow[] {
  const limit = findGrokLimit(data);
  if (!limit) return [];
  const name = String(limit.period ?? "").toLowerCase() === "weekly" ? "7d" : "cycle";
  return [{ name, used: asNumber(limit.usedPercent)!, resetsAt: resetTime(limit.resetsAt ?? limit.resetsAtMs ?? limit.resetAt) }];
}

const GROK_API_ORIGIN = "https://api2.cursor.sh";
const GROK_USAGE_URL = `${GROK_API_ORIGIN}/aiserver.v1.DashboardService/GetCurrentPeriodUsage`;

/** 内部模型和其他模型各有一套额度；套餐不分这两套时返回空。 */
export function parseGrokPools(data: Record<string, any>): UsageWindow[] {
  const plan = data.planUsage ?? {};
  const auto = asNumber(plan.autoPercentUsed);
  const api = asNumber(plan.apiPercentUsed);
  if (auto === undefined && api === undefined) return [];
  const resetsAt = resetTime(data.billingCycleEnd);
  // 接口会省略值为 0 的字段。
  return [
    { name: "auto", used: auto ?? 0, resetsAt },
    { name: "api", used: api ?? 0, resetsAt },
  ];
}

/** Grok CLI 保存的登录凭据，只交给签发它的那个服务。 */
export function grokPoolToken(auth: Record<string, any>): string | undefined {
  const session = auth?.["cursor::session"];
  if (typeof session?.key !== "string" || !session.key) return undefined;
  return (session.api_origin ?? GROK_API_ORIGIN) === GROK_API_ORIGIN ? session.key : undefined;
}

/** `grok usage` 只给合计，分开的两套额度要从账单接口读。 */
async function grokPools(env: NodeJS.ProcessEnv): Promise<UsageWindow[]> {
  if (!env.GROK_HOME) return [];
  const token = grokPoolToken(readJson<Record<string, any>>(path.join(env.GROK_HOME, "auth.json"), {}));
  if (!token) return [];
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const response = await fetch(GROK_USAGE_URL, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", "Connect-Protocol-Version": "1" },
        body: "{}",
        redirect: "error",
        signal: AbortSignal.timeout(12_000),
      });
      if (response.ok) return parseGrokPools((await response.json()) as Record<string, any>);
      if (response.status < 500 && response.status !== 429) return [];
    } catch {
      // 网络波动，再试一次。
    }
  }
  return [];
}

export async function grokUsage(env: NodeJS.ProcessEnv): Promise<UsageWindow[]> {
  const pools = await grokPools(env);
  if (pools.length) return pools;
  let out: string;
  try {
    out = await capture(grokBinary(env), ["usage", "--json"], env, { timeoutMs: 40_000 });
  } catch (err) {
    const stderr = String((err as { stderr?: unknown }).stderr ?? "").trim();
    throw new Error((stderr.split("\n")[0] || (err as Error).message).replace(/^Error:\s*/, "").slice(0, 300));
  }
  try {
    return parseGrokUsage(JSON.parse(out) as Record<string, any>);
  } catch {
    // 没有可报告的额度时只打印一句说明。
    return [];
  }
}

function windowResetAt(window: UsageWindow): number {
  const raw = window.resetsAt;
  // statusline 给的是秒级时间戳，get_usage 给的是 ISO 字符串。
  return typeof raw === "number" ? raw * 1000 : raw ? Date.parse(String(raw)) : Number.NaN;
}

function windowSpent(window: UsageWindow, now: number): boolean {
  if ((window.used ?? 0) < 99.5) return false;
  const stamp = windowResetAt(window);
  return Number.isNaN(stamp) || stamp > now;
}

/** 任一窗口用满且尚未重置即为耗尽。Cursor 两套额度都用完才算账号耗尽。 */
export function exhausted(windows: UsageWindow[], now = Date.now()): { full: boolean; resetAt: number | null } {
  const split = windows.filter((window) => window.name === "auto" || window.name === "api");
  // 自有模型用完后会转到其他模型额度，只满一池时账号还能继续用。
  const considered = split.length === 2 ? split : windows;
  const spent = considered.filter((window) => windowSpent(window, now));
  const full = split.length === 2 ? spent.length === 2 : spent.length > 0;
  let resetAt: number | null = null;
  if (full) {
    for (const window of spent) {
      const stamp = windowResetAt(window);
      if (!Number.isNaN(stamp)) resetAt = Math.max(resetAt ?? 0, stamp);
    }
  }
  return { full, resetAt };
}

export function commandExists(name: string, env: NodeJS.ProcessEnv): boolean {
  try {
    execFileSync("/bin/sh", ["-c", `command -v ${name}`], { env, stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}
