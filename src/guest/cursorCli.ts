// 内部名为 cursor 的工具统一运行 Grok CLI：定位程序、准备账号目录、查找已保存的会话。
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { accountDir, linkShared, root } from "./common";

const executable = (file: string): boolean => {
  try {
    fs.accessSync(file, fs.constants.X_OK);
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
};

const listDir = (dir: string): string[] => {
  try {
    return fs.readdirSync(dir);
  } catch {
    return [];
  }
};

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

function grokBinaryUsable(file: string, env: NodeJS.ProcessEnv): boolean {
  if (!executable(file)) return false;
  return isGrokCli("", resolvedPath(file)) || isGrokCli(readCliVersion(file, env));
}

function linkBin(target: string, link: string): void {
  fs.mkdirSync(path.dirname(link), { recursive: true, mode: 0o755 });
  const current = fs.lstatSync(link, { throwIfNoEntry: false });
  if (current?.isSymbolicLink() && fs.readlinkSync(link) === target) return;
  fs.rmSync(link, { force: true });
  fs.symlinkSync(target, link);
}

/** 找回磁盘上的 Grok 二进制；找不到就返回空字符串。 */
export function findGrokCliBinary(home = os.homedir(), env: NodeJS.ProcessEnv = process.env): string {
  const candidates = [
    path.join(home, ".grok", "bin", "agent-host"),
    path.join(home, ".grok", "bin", "grok"),
    path.join(home, ".local", "bin", "grok"),
  ];
  const downloads = path.join(home, ".grok", "downloads");
  const names = listDir(downloads).sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
  for (const name of names) {
    if (name.startsWith("agent-host")) candidates.push(path.join(downloads, name));
  }
  for (const candidate of candidates) {
    if (grokBinaryUsable(candidate, env)) return resolvedPath(candidate);
  }
  return "";
}

/** 把 `grok` 和原来的 `agent` / `cursor-agent` 都指向 Grok，返回程序路径。 */
export function pinCliLinks(home = os.homedir(), env: NodeJS.ProcessEnv = process.env): string {
  const grok = findGrokCliBinary(home, env);
  if (!grok) return "";
  for (const name of ["grok", "agent", "cursor-agent"]) linkBin(grok, path.join(home, ".local", "bin", name));
  return grok;
}

/** 各账号共用的会话存储。Grok 把会话放在 $GROK_HOME/agent-host，凭据留在各自的 $GROK_HOME。 */
export const grokStore = (cage = root()) => path.join(cage, "shared", "cursor", "grok-host");
export const grokLegacyStore = (cage = root()) => path.join(cage, "shared", "cursor", "grok-sessions");

/** 准备这个账号的 Grok 环境，返回要启动的程序。 */
export function prepareGrok(env: NodeJS.ProcessEnv, account: string, home = os.homedir()): string {
  const binary = pinCliLinks(home, env);
  if (!binary) throw new Error("虚拟机内尚未安装 Grok CLI，请运行 cagemate up 完成安装");
  prepareGrokEnv(env, account);
  env.CAGE_GROK_BIN = binary;
  return binary;
}

/** Grok 凭据按账号隔离；会话存储在账号之间共享，换号后还能续接。 */
export function prepareGrokEnv(env: NodeJS.ProcessEnv, account: string): void {
  const grokHome = path.join(accountDir("cursor", account), "grok");
  fs.mkdirSync(grokHome, { recursive: true, mode: 0o700 });
  linkShared(path.join(grokHome, "sessions"), grokLegacyStore());
  const store = path.join(grokHome, "agent-host");
  // 以前单独存过会话的账号保留原目录，合并两个数据库会丢记录。
  const own = fs.lstatSync(store, { throwIfNoEntry: false })?.isDirectory() && listDir(path.join(store, "sessions")).length > 0;
  if (!own) linkShared(store, grokStore());
  env.GROK_HOME = grokHome;
  // 程序装在 ~/.grok，按账号隔离的目录里不自动更新。
  env.GROK_DISABLE_AUTOUPDATER = "1";
  for (const name of ["XAI_API_KEY", "GROK_CODE_XAI_API_KEY", "GROK_AUTH", "GROK_AUTH_PATH"]) delete env[name];
}

const nested = (dir: string, id: string) => listDir(dir).some((group) => fs.existsSync(path.join(dir, group, id)));

/** 这个 ID 有没有保存过的会话。Grok 也能直接续接旧版 Cursor CLI 留下的会话。 */
export function hasGrokSession(env: NodeJS.ProcessEnv, id: string, cage = root()): boolean {
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(id)) return false;
  const home = env.GROK_HOME || "";
  return (
    (!!home && (fs.existsSync(path.join(home, "agent-host", "sessions", id)) || nested(path.join(home, "sessions"), id))) ||
    nested(path.join(cage, "shared", "cursor", "chats"), id)
  );
}
