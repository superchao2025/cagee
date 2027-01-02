// 识别虚拟机里的 Cursor CLI 与 Grok Build，并保证两者同时可用、互不覆盖。
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { accountDir, linkShared, readJson, root } from "./common";

export type CursorDialect = "cursor" | "grok";

export interface CursorLaunch {
  binary: string;
  dialect: CursorDialect;
}

interface GrokSwitchRecord {
  state?: string;
  previous?: { cursorAgentTarget?: string | null };
}

const executable = (file: string): boolean => {
  try {
    fs.accessSync(file, fs.constants.X_OK);
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
};

export function isCursorCli(value: string): value is CursorDialect {
  return value === "cursor" || value === "grok";
}

export function isGrokCli(versionText: string, resolvedPath = ""): boolean {
  if (/^grok\b/i.test(versionText.trim())) return true;
  const normalized = resolvedPath.replace(/\\/g, "/");
  return normalized.includes("/.grok/") || /(?:^|\/)agent-host(?:-|$)/.test(normalized);
}

export function whichCommand(name: string, env: NodeJS.ProcessEnv = process.env): string {
  if (name.includes("/")) return name;
  for (const dir of (env.PATH || "").split(path.delimiter)) {
    if (!dir) continue;
    const candidate = path.join(dir, name);
    if (executable(candidate)) return candidate;
  }
  return name;
}

export function readCliVersion(binary: string, env: NodeJS.ProcessEnv = process.env): string {
  try {
    return execFileSync(binary, ["--version"], { encoding: "utf8", timeout: 5_000, env }).trim();
  } catch {
    return "";
  }
}

function resolvedPath(file: string): string {
  try {
    return fs.realpathSync(file);
  } catch {
    return file;
  }
}

function cursorAgentUsable(file: string, env: NodeJS.ProcessEnv): boolean {
  if (!executable(file)) return false;
  return !isGrokCli(readCliVersion(file, env), resolvedPath(file));
}

function grokBinaryUsable(file: string, env: NodeJS.ProcessEnv): boolean {
  if (!executable(file)) return false;
  const version = readCliVersion(file, env);
  return isGrokCli(version, resolvedPath(file)) || /^grok\b/i.test(version);
}

function linkBin(target: string, link: string): void {
  fs.mkdirSync(path.dirname(link), { recursive: true, mode: 0o755 });
  const current = fs.lstatSync(link, { throwIfNoEntry: false });
  if (current?.isSymbolicLink() && fs.readlinkSync(link) === target) return;
  fs.rmSync(link, { force: true });
  fs.symlinkSync(target, link);
}

/** 在 Grok 切换后找回原来的 Cursor CLI；找不到就返回空字符串。 */
export function findCursorCliBinary(
  home = os.homedir(),
  env: NodeJS.ProcessEnv = process.env,
  configDir = path.join(home, ".cursor"),
): string {
  const record = readJson<GrokSwitchRecord>(path.join(configDir, "grok-switch.json"), {});
  const previous = record.previous?.cursorAgentTarget;
  if (previous && cursorAgentUsable(previous, env)) return previous;
  const versions = path.join(home, ".local", "share", "cursor-agent", "versions");
  let names: string[] = [];
  try {
    names = fs.readdirSync(versions).sort().reverse();
  } catch {
    names = [];
  }
  for (const name of names) {
    const candidate = path.join(versions, name, "cursor-agent");
    if (cursorAgentUsable(candidate, env)) return candidate;
  }
  const agent = path.join(home, ".local", "bin", "agent");
  if (cursorAgentUsable(agent, env)) return resolvedPath(agent);
  return "";
}

/** 找回磁盘上的 Grok 二进制；找不到就返回空字符串。 */
export function findGrokCliBinary(home = os.homedir(), env: NodeJS.ProcessEnv = process.env): string {
  const candidates = [
    path.join(home, ".local", "bin", "grok"),
    path.join(home, ".grok", "bin", "grok"),
    path.join(home, ".grok", "bin", "agent-host"),
  ];
  const downloads = path.join(home, ".grok", "downloads");
  try {
    for (const name of fs.readdirSync(downloads).sort().reverse()) {
      if (name.startsWith("agent-host")) candidates.push(path.join(downloads, name));
    }
  } catch {
    // 还没下载过 Grok。
  }
  for (const candidate of candidates) {
    if (grokBinaryUsable(candidate, env)) return resolvedPath(candidate);
  }
  return "";
}

/**
 * 把 `agent` / `cursor-agent` 固定到 Cursor CLI，把 `grok` 固定到 Grok。
 * 官方 Grok 安装脚本会改写 `agent`，启动前再钉回去。
 */
export function pinCliLinks(home = os.homedir(), env: NodeJS.ProcessEnv = process.env): void {
  const bin = path.join(home, ".local", "bin");
  const cursor = findCursorCliBinary(home, env);
  if (cursor) {
    linkBin(cursor, path.join(bin, "agent"));
    linkBin(cursor, path.join(bin, "cursor-agent"));
  }
  const grok = findGrokCliBinary(home, env);
  if (grok) linkBin(grok, path.join(bin, "grok"));
}

/**
 * 按会话指定的 CLI 启动。Cursor 会话只用 Cursor CLI，Grok 会话只用 Grok，互不回退。
 */
export function resolveCursorLaunch(
  env: NodeJS.ProcessEnv = process.env,
  home = os.homedir(),
  preferred: CursorDialect = "cursor",
): CursorLaunch {
  pinCliLinks(home, env);
  if (preferred === "grok") {
    const grok = findGrokCliBinary(home, env);
    if (!grok) throw new Error("虚拟机内尚未安装 Grok CLI，请运行 cagemate up 完成安装");
    return { binary: grok, dialect: "grok" };
  }
  const cursor = findCursorCliBinary(home, env);
  if (cursor) return { binary: cursor, dialect: "cursor" };
  const agent = whichCommand("agent", env);
  if (cursorAgentUsable(agent, env)) return { binary: agent, dialect: "cursor" };
  throw new Error("虚拟机内尚未安装 Cursor CLI，请运行 cagemate up 完成安装");
}

/** 按实际要启动的 CLI 补齐环境变量。 */
export function prepareCursorEnv(env: NodeJS.ProcessEnv, account: string, dialect: CursorDialect): void {
  if (dialect === "grok") {
    prepareGrokEnv(env, account);
    return;
  }
  // 切换到 Grok 后，旧版 Cursor CLI 在交互终端里启动时会自己转交给 Grok（非终端下不会）。
  // 这是它转交时用来防止循环的标记，带上后就留在 Cursor CLI。
  env.CURSOR_AGENT_GROK_HANDOFF = "1";
}

/** Grok 凭据和会话按账号隔离；会话目录在账号之间共享，换号后还能续接。 */
function prepareGrokEnv(env: NodeJS.ProcessEnv, account: string): void {
  const grokHome = path.join(accountDir("cursor", account), "grok");
  fs.mkdirSync(grokHome, { recursive: true, mode: 0o700 });
  linkShared(path.join(grokHome, "sessions"), path.join(root(), "shared", "cursor", "grok-sessions"));
  env.GROK_HOME = grokHome;
}
