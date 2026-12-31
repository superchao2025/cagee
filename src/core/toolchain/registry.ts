// 本机编译环境登记表。路径由环境 agent 提供，版本一律以本机实际执行结果为准。
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { readDocument, transaction, writeDocument } from "../db";
import { contains } from "../hostBridge/common";
import { paths } from "../paths";
import { canonicalName, catalogItem } from "./catalog";

export type ToolStatus = "ready" | "missing" | "declined";

export interface ToolEntry {
  name: string;
  status: ToolStatus;
  version: string;
  /** 可执行文件或目录的绝对路径。 */
  path: string;
  env: Record<string, string>;
  usage: string;
  /** 同名多版本时默认使用的一个。 */
  default: boolean;
}

export interface Registry {
  /** 最近一次完整扫描的时间。 */
  scannedAt: number | null;
  tools: ToolEntry[];
}

/** 环境 agent 提交的原始记录，逐项校验。 */
export interface ToolInput {
  name?: unknown;
  status?: unknown;
  path?: unknown;
  env?: unknown;
  default?: unknown;
}

export interface HostDir {
  label: string;
  path: string;
}

export const ENV_NAMES: ReadonlySet<string> = new Set([
  "JAVA_HOME", "ANDROID_HOME", "ANDROID_SDK_ROOT", "ANDROID_NDK_HOME", "ANDROID_NDK_ROOT", "DEVELOPER_DIR", "GOPATH", "GOROOT",
  "CARGO_HOME", "RUSTUP_HOME", "GRADLE_USER_HOME", "MAVEN_HOME", "M2_HOME", "FLUTTER_ROOT", "DOTNET_ROOT", "PNPM_HOME", "BUN_INSTALL", "PUB_CACHE",
]);

const NAME = /^[a-z0-9][a-z0-9+._-]{0,39}$/;
/** 清单外的名称不能指向这些系统命令。 */
const RESERVED = new Set([
  "sh", "bash", "zsh", "fish", "env", "sudo", "su", "rm", "mv", "cp", "dd", "ln", "chmod", "chown", "kill", "killall",
  "open", "osascript", "curl", "ssh", "scp", "security", "launchctl", "defaults", "diskutil",
]);
const SYSTEM_DIRS = new Set(["/usr/bin", "/bin", "/usr/sbin", "/sbin"]);
const VERSION_TIMEOUT_MS = 120_000;

export function checkName(input: string): string {
  const name = canonicalName(input);
  if (!NAME.test(name) || RESERVED.has(name)) throw new Error(`环境名称无效：${input}`);
  return name;
}

/** 登记表在数据库里的文档名。 */
export const REGISTRY_DOCUMENT = "toolchains";

export function loadRegistry(): Registry {
  try {
    const saved = readDocument<Partial<Registry>>(REGISTRY_DOCUMENT, {});
    return { scannedAt: saved.scannedAt ?? null, tools: Array.isArray(saved.tools) ? saved.tools : [] };
  } catch (err) {
    // 内容损坏时当作没扫描过，重新扫描会覆盖；数据库本身的错误照常抛出。
    if (!(err instanceof SyntaxError)) throw err;
    return { scannedAt: null, tools: [] };
  }
}

export function saveRegistry(registry: Registry): void {
  writeDocument(REGISTRY_DOCUMENT, registry);
}

/** 读-改-写在同一个事务里完成。 */
export function updateRegistry(change: (current: Registry) => Registry): void {
  transaction(() => saveRegistry(change(loadRegistry())));
}

function isFile(file: string): boolean {
  try {
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
}

function isDirectory(file: string): boolean {
  try {
    return fs.statSync(file).isDirectory();
  } catch {
    return false;
  }
}

export function isExecutable(file: string): boolean {
  try {
    fs.accessSync(file, fs.constants.X_OK);
    return isFile(file);
  } catch {
    return false;
  }
}

/** 登记为可用且现在仍然存在；卸载掉的环境不再使用。 */
export function available(entry: ToolEntry): boolean {
  if (entry.status !== "ready") return false;
  return catalogItem(entry.name)?.bins.length === 0 ? isDirectory(entry.path) : isExecutable(entry.path);
}

/** wanted 支持前缀（17、3.12）和下限（17+）。 */
export function versionMatches(name: string, actual: string, wanted: string): boolean {
  if (!wanted) return true;
  // JDK 8 及以前的版本号写作 1.8。
  const normalize = (version: string) => (name === "jdk" ? version.replace(/^1\./, "") : version);
  const atLeast = wanted.endsWith("+");
  const want = normalize(wanted.replace(/^v/i, "").replace(/\+$/, ""));
  return actual.split(", ").some((item) => {
    const have = normalize(item.replace(/^[A-Za-z]+ /, ""));
    if (atLeast) return have.localeCompare(want, "en", { numeric: true }) >= 0;
    return have === want || [".", "_", "-", "+"].some((sep) => have.startsWith(`${want}${sep}`));
  });
}

/** 同名的可用环境，默认项排在最前。 */
export function readyEntries(tools: readonly ToolEntry[], name: string): ToolEntry[] {
  return tools.filter((item) => item.name === name && available(item)).sort((a, b) => Number(b.default) - Number(a.default));
}

export function findReady(tools: readonly ToolEntry[], name: string, version = ""): ToolEntry | undefined {
  return readyEntries(tools, name).find((item) => versionMatches(name, item.version, version));
}

/** 清单外登记成功的工具名，也允许用 mac <名称> 执行。 */
export function customTools(tools: readonly ToolEntry[]): string[] {
  return [...new Set(tools.filter((item) => !catalogItem(item.name) && available(item)).map((item) => item.name))];
}

/** 把登记结果补进本机构建环境；用户 shell 里已有的设置优先。 */
export function toolchainEnv(source: NodeJS.ProcessEnv, tools: readonly ToolEntry[]): NodeJS.ProcessEnv {
  const env = { ...source };
  const dirs: string[] = [];
  for (const name of new Set(tools.map((item) => item.name))) {
    const entry = readyEntries(tools, name)[0];
    if (!entry) continue;
    for (const [key, value] of Object.entries(entry.env)) if (ENV_NAMES.has(key)) env[key] ||= value;
    const dir = path.dirname(entry.path);
    if (isFile(entry.path) && !SYSTEM_DIRS.has(dir)) dirs.push(dir);
  }
  if (dirs.length) env.PATH = [...new Set([...(env.PATH ?? "").split(":").filter(Boolean), ...dirs])].join(":");
  return env;
}

export function parseVersion(name: string, output: string): string {
  if (name === "ios-simulator") {
    return [...output.matchAll(/^(iOS|watchOS|tvOS|visionOS|xrOS) (\d+(?:\.\d+)*)/gm)].map((match) => `${match[1]} ${match[2]}`).join(", ");
  }
  const special = name === "jdk" ? /version "([^"]+)"/ : name === "platform-tools" ? /^Version (\d+(?:\.\d+)+)/m : undefined;
  return special?.exec(output)?.[1] ?? /\d+\.\d+(?:\.\d+)*(?:_\d+)?/.exec(output)?.[0] ?? /\d+/.exec(output)?.[0] ?? "";
}

function capture(file: string, args: string[], env: NodeJS.ProcessEnv): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = execFile(file, args, { env, cwd: os.homedir(), timeout: VERSION_TIMEOUT_MS, maxBuffer: 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) reject(new Error(`执行 ${file} ${args.join(" ")} 失败：${(stderr || err.message).trim().slice(-300)}`));
      else resolve(`${stdout}\n${stderr}`);
    });
    child.stdin?.end();
  });
}

function directoryVersion(name: string, dir: string): string {
  if (!isDirectory(dir)) throw new Error(`${name}：${dir} 不是目录`);
  if (name === "android-ndk") {
    let text = "";
    try {
      text = fs.readFileSync(path.join(dir, "source.properties"), "utf8");
    } catch {
      // 下面按无法识别处理。
    }
    const revision = /Pkg\.Revision\s*=\s*(\S+)/.exec(text)?.[1];
    if (!revision) throw new Error(`${name}：${dir} 不是 NDK 目录（缺少 source.properties）`);
    return revision;
  }
  if (!["platform-tools", "platforms", "build-tools"].some((item) => isDirectory(path.join(dir, item)))) {
    throw new Error(`${name}：${dir} 不是 Android SDK 目录`);
  }
  let platforms: string[] = [];
  try {
    platforms = fs.readdirSync(path.join(dir, "platforms")).filter((item) => !item.startsWith("."));
  } catch {
    // 还没有安装任何平台。
  }
  return platforms.sort((a, b) => b.localeCompare(a, "en", { numeric: true }))[0] ?? "";
}

/** 从路径就能确定的变量，不依赖环境 agent 填写。 */
function derivedEnv(name: string, file: string, real: string): Record<string, string> {
  if (name === "jdk") {
    const home = path.dirname(path.dirname(real));
    return isFile(path.join(home, "release")) ? { JAVA_HOME: home } : {};
  }
  if (name === "android-sdk") return { ANDROID_HOME: file, ANDROID_SDK_ROOT: file };
  if (name === "android-ndk") return { ANDROID_NDK_HOME: file };
  if (name === "xcode") {
    const developer = /^(.*\.app\/Contents\/Developer)\//.exec(real)?.[1];
    return developer ? { DEVELOPER_DIR: developer } : {};
  }
  return {};
}

function inputEnv(name: string, value: unknown): Record<string, string> {
  if (value === undefined || value === null) return {};
  if (typeof value !== "object" || Array.isArray(value)) throw new Error(`${name}：env 应为对象`);
  const out: Record<string, string> = {};
  for (const [key, item] of Object.entries(value)) {
    if (!ENV_NAMES.has(key)) throw new Error(`${name}：不支持的环境变量 ${key}`);
    if (typeof item !== "string" || !path.isAbsolute(item) || !isDirectory(item)) throw new Error(`${name}：${key} 应为已存在目录的绝对路径`);
    out[key] = item;
  }
  return out;
}

export function expandHome(value: string, home = os.homedir()): string {
  return value === "~" || value.startsWith("~/") ? path.join(home, value.slice(1)) : value;
}

export interface VerifyOptions {
  env: NodeJS.ProcessEnv;
  /** 虚拟机可写的目录，里面的程序不登记。 */
  shared: readonly string[];
}

/** 校验一条记录：路径存在、可执行，并实际运行版本命令。 */
export async function verifyEntry(input: ToolInput, options: VerifyOptions): Promise<ToolEntry> {
  if (typeof input?.name !== "string") throw new Error("缺少 name");
  const name = checkName(input.name);
  const item = catalogItem(name);
  const usage = item?.usage ?? `mac ${name}`;
  if (input.status === "missing") return { name, status: "missing", version: "", path: "", env: {}, usage, default: false };
  if (input.status !== undefined && input.status !== "ready") throw new Error(`${name}：status 只能是 ready 或 missing`);

  const file = typeof input.path === "string" ? expandHome(input.path) : "";
  if (!path.isAbsolute(file) || file.split("/").includes("..")) throw new Error(`${name}：path 应为绝对路径`);
  let real: string;
  try {
    real = fs.realpathSync(file);
  } catch {
    throw new Error(`${name}：路径不存在 ${file}`);
  }
  if (options.shared.some((root) => contains(root, real) || contains(root, file))) throw new Error(`${name}：不能登记项目目录内的程序`);

  const env = { ...derivedEnv(name, file, real), ...inputEnv(name, input.env) };
  let version: string;
  if (item && item.bins.length === 0) version = directoryVersion(name, file);
  else {
    const bins = item?.bins ?? [name];
    if (!bins.includes(path.basename(file))) throw new Error(`${name}：可执行文件名应为 ${bins.join("、")}`);
    if (!isExecutable(file)) throw new Error(`${name}：${file} 不可执行`);
    version = parseVersion(name, await capture(file, item?.versionArgs ?? ["--version"], { ...options.env, ...env }));
    if (!version) throw new Error(name === "ios-simulator" ? `${name}：没有安装模拟器运行时` : `${name}：没有读到版本号`);
  }
  return { name, status: "ready", version, path: file, env, usage, default: input.default === true };
}

/**
 * 按名称合并：同一路径更新，已删除的丢掉；
 * 只报告“没找到”时不覆盖仍然可用的记录，也不覆盖用户的拒绝记录。
 */
export function mergeEntries(current: readonly ToolEntry[], incoming: readonly ToolEntry[]): ToolEntry[] {
  let result = [...current];
  for (const name of new Set(incoming.map((item) => item.name))) {
    const old = result.filter((item) => item.name === name);
    const oldReady = old.filter(available);
    const ready = [...new Map(incoming.filter((item) => item.name === name && item.status === "ready").map((item) => [item.path, item])).values()];
    let next: ToolEntry[];
    if (ready.length) {
      const replaced = new Set(ready.map((item) => item.path));
      const kept = oldReady.filter((item) => !replaced.has(item.path));
      const chosen = (ready.find((item) => item.default) ?? kept.find((item) => item.default) ?? ready[0]!).path;
      next = [...kept, ...ready].map((item) => ({ ...item, default: item.path === chosen }));
    } else if (oldReady.length) next = oldReady;
    else next = [old.find((item) => item.status === "declined") ?? incoming.find((item) => item.name === name)!];
    result = [...result.filter((item) => item.name !== name), ...next];
  }
  return result;
}

/** 常用缓存与临时目录，只列已经存在的。 */
export function hostDirs(home = os.homedir()): HostDir[] {
  const candidates: [string, string][] = [
    ["临时目录（虚拟机与 Mac 同一路径）", paths.tmp],
    ["Gradle 目录", path.join(home, ".gradle")],
    ["Maven 仓库", path.join(home, ".m2", "repository")],
    ["npm 缓存", path.join(home, ".npm")],
    ["pnpm 仓库", path.join(home, "Library", "pnpm", "store")],
    ["Go 模块缓存", path.join(home, "go", "pkg", "mod")],
    ["Cargo 缓存", path.join(home, ".cargo", "registry")],
    ["Xcode DerivedData", path.join(home, "Library", "Developer", "Xcode", "DerivedData")],
  ];
  return candidates.filter(([, dir]) => isDirectory(dir)).map(([label, dir]) => ({ label, path: dir }));
}

export function freeGiB(dir = os.homedir()): number | null {
  try {
    const stat = fs.statfsSync(dir);
    return Math.floor((stat.bavail * stat.bsize) / 1024 ** 3);
  } catch {
    return null;
  }
}
