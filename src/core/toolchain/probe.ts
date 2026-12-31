// 环境 agent 的只读查找：不经过 shell，只放行查询类命令。
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { which } from "../hostBridge/build";
import { contains } from "../hostBridge/common";
import { CATALOG } from "./catalog";
import { checkName, ENV_NAMES, expandHome } from "./registry";

const PROBE_TIMEOUT_MS = 60_000;
const MAX_OUTPUT = 32 * 1024;
const VERSION_MANAGERS = ["brew", "pyenv", "rbenv", "fnm", "asdf", "mise"];
/** 除清单内的可执行文件外，还可以查版本的工具。 */
const VERSION_BINS = new Set([
  ...CATALOG.flatMap((item) => item.bins),
  ...VERSION_MANAGERS,
  "javac", "swift", "swiftc", "rustc", "gcc", "g++", "clang++", "pip", "python", "gem",
]);
/** 用 version 子命令查版本的工具；其他工具的同名子命令可能改文件。 */
const VERSION_SUBCOMMAND = new Set(["go", "tuist", "adb", "aapt2"]);
const EXTRA_ENV = ["PATH", "SDKMAN_DIR", "NVM_DIR", "PYENV_ROOT", "HOMEBREW_PREFIX"];

export interface ProbeOptions {
  env: NodeJS.ProcessEnv;
  /** 虚拟机可写的目录，里面的程序不执行。 */
  shared: readonly string[];
  /** 本次任务指定的清单外名称。 */
  extra?: readonly string[];
  home?: string;
}

export interface ProbePlan {
  file: string;
  args: string[];
}

const same = (args: string[], ...expected: string[]) => args.length === expected.length && expected.every((item, index) => args[index] === item);
const plain = (args: string[]) => args.every((item) => !item.startsWith("-"));

const RULES: Record<string, (args: string[]) => boolean> = {
  which: (args) => args.every((item) => item === "-a" || !item.startsWith("-")),
  ls: (args) => args.every((item) => !item.startsWith("-") || /^-[1aAdhlLFpt]+$/.test(item)),
  // java_home 的 --exec 能执行任意命令，只放行列出和按版本查询。
  java_home: (args) =>
    args.every((item, index) => item === "-V" || item === "-X" || item === "-v" || (args[index - 1] === "-v" && /^[\d.+]+$/.test(item))),
  "xcode-select": (args) => same(args, "-p") || same(args, "--print-path") || same(args, "--version"),
  xcrun: (args) =>
    (args.length === 2 && args[0] === "--find" && plain(args.slice(1))) ||
    same(args, "--show-sdk-version") ||
    same(args, "--show-sdk-path") ||
    same(args, "simctl", "list", "runtimes"),
  xcodebuild: (args) => same(args, "-showsdks"),
  brew: (args) =>
    (args[0] === "list" && args.slice(1).every((item) => ["--versions", "--cask", "--formula"].includes(item) || !item.startsWith("-"))) ||
    (args[0] === "--prefix" && plain(args.slice(1))),
  sdkmanager: (args) => same(args, "--list_installed"),
  rustup: (args) => same(args, "toolchain", "list") || same(args, "target", "list", "--installed"),
  pyenv: (args) => same(args, "versions"),
  rbenv: (args) => same(args, "versions"),
  fnm: (args) => same(args, "list"),
  asdf: (args) => args[0] === "list" && plain(args),
  mise: (args) => (args[0] === "ls" || args[0] === "list") && plain(args),
};

export function planProbe(command: readonly string[], options: ProbeOptions): ProbePlan {
  const home = options.home ?? os.homedir();
  const [head = "", ...rest] = command;
  const program = expandHome(head, home);
  const name = path.basename(program);
  const args = rest.map((item) => expandHome(item, home));

  const isVersion =
    args.length === 1 && (["--version", "-version", "-V"].includes(args[0]!) || (args[0] === "version" && VERSION_SUBCOMMAND.has(name)));
  const extra = (options.extra ?? []).map(checkName);
  if (!(RULES[name]?.(args) || (isVersion && (VERSION_BINS.has(name) || extra.includes(name))))) {
    throw new Error(`probe 不支持这条命令：${command.join(" ")}`);
  }

  let file: string | undefined;
  if (program.includes("/")) file = path.isAbsolute(program) ? program : undefined;
  else file = name === "java_home" ? "/usr/libexec/java_home" : which(name, options.env.PATH ?? "");
  if (!file) throw new Error(`本机没有找到 ${head}`);
  let real = file;
  try {
    real = fs.realpathSync(file);
  } catch {
    throw new Error(`本机没有找到 ${head}`);
  }
  if (options.shared.some((root) => contains(root, real) || contains(root, file))) throw new Error("不能执行项目目录内的程序");
  return { file, args };
}

/** 只返回和编译工具链有关的环境变量。 */
export function probeEnv(env: NodeJS.ProcessEnv): string {
  return [...EXTRA_ENV, ...ENV_NAMES]
    .filter((name) => env[name])
    .map((name) => `${name}=${env[name]}`)
    .join("\n");
}

export function runProbe(plan: ProbePlan, env: NodeJS.ProcessEnv): Promise<{ code: number; out: string }> {
  return new Promise((resolve) => {
    const child = execFile(
      plan.file,
      plan.args,
      { env, cwd: os.homedir(), timeout: PROBE_TIMEOUT_MS, maxBuffer: 4 * 1024 * 1024 },
      (err, stdout, stderr) => {
        const code = err ? (typeof err.code === "number" ? err.code : 1) : 0;
        const text = `${stdout}${stderr}` || (err ? err.message : "");
        resolve({ code, out: text.slice(0, MAX_OUTPUT) });
      },
    );
    child.stdin?.end();
  });
}
