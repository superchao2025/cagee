// 本机构建通道：虚拟机里的编译、打包、安装命令转到本机执行，输出实时传回。
// 构建脚本本身就能执行任意代码，所以工具清单只用来避免误用，不是安全边界；边界是设置里的开关。
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { paths } from "../paths";
import { customTools, loadRegistry, toolchainEnv, type ToolEntry } from "../toolchain/registry";
import type { EnvReply, Note } from "../toolchain/service";
import { resolveShared } from "./common";
import { findDeveloperDir } from "./ios";

/** 在虚拟机里放同名命令，直接调用即转到本机。`java` 只转发 Gradle / Maven 包装脚本，由虚拟机端判断。 */
export const SHIM_TOOLS = [
  "mac", "java", "javac", "kotlinc", "gradle", "mvn",
  "adb", "emulator", "avdmanager", "sdkmanager", "aapt", "aapt2", "apksigner", "zipalign", "bundletool",
  "xcodebuild", "xcrun", "swift", "pod", "fastlane", "ios-deploy", "xcodegen", "tuist",
  "flutter", "dart",
  "open",
] as const;

/** 虚拟机里可能另有用途，只能用 `mac <命令>` 明确转发。 */
export const EXPLICIT_TOOLS = [
  "node", "npm", "npx", "pnpm", "yarn", "bun", "go", "cargo", "rustc", "rustup", "make", "cmake", "ninja", "clang",
  "python3", "pip3", "uv", "poetry", "ruby", "bundle", "dotnet", "git",
  "pgrep", "ps", "pkill", "kill", "killall",
] as const;

const ALLOWED = new Set<string>([...SHIM_TOOLS.filter((name) => name !== "mac"), ...EXPLICIT_TOOLS]);

/** 管理 adb 服务本身的子命令直接交给本机 adb，其余经过滤代理，让 reverse / forward 指向虚拟机端口。 */
const ADB_SERVER_COMMANDS = new Set(["start-server", "kill-server", "connect", "disconnect", "pair", "reconnect", "mdns", "server-status"]);
const ADB_VALUE_FLAGS = new Set(["-s", "-t", "-H", "-P", "-L"]);

const SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
type BuildSignal = (typeof SIGNALS)[number];

const MAX_LINE = 4 * 1024 * 1024;
const ENV_TTL_MS = 5 * 60_000;
const ENV_TIMEOUT_MS = 15_000;
const KILL_AFTER_MS = 5_000;
/** 进程已退出但后台子进程仍占着输出管道时，静默这么久就结束。 */
const DRAIN_MS = 1_000;
const ENV_MARK = "__CAGEMATE_ENV__";

export interface BuildContext {
  blocked(): string | undefined;
  shared(): string[];
  log(message: string): void;
  /** 处理 mac env …：本机编译环境的查询、查找和安装。 */
  toolchain?(args: string[], note: Note): Promise<EnvReply>;
  /** 处理 cagemate-mcp …：agent 安装、修改或删除 MCP 服务。 */
  mcp?(args: string[], cwd: string): string | Promise<string>;
  /** 处理 cagemate-config …：查看和修改 Cagemate 配置。cancelled 表示命令已经断开。 */
  agentConfig?(args: string[], cwd: string, cancelled: () => boolean): Promise<string>;
  /** 这条连接不执行本机命令，本机构建开关变化时不要断开它。 */
  keepOpen?(): void;
  /** 供测试替换。 */
  env?(): Promise<NodeJS.ProcessEnv>;
}

export interface BuildRequest {
  tool: string;
  args: string[];
  cwd: string;
}

export interface BuildPlan {
  file: string;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
}

type Input = { in?: string; eof?: boolean; signal?: string };
type Output = { out: string } | { err: string } | { exit: number };

const isFile = (file: string): boolean => {
  try {
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
};

const executable = (file: string): boolean => {
  try {
    fs.accessSync(file, fs.constants.X_OK);
    return isFile(file);
  } catch {
    return false;
  }
};

export function which(name: string, searchPath: string): string | undefined {
  return searchPath
    .split(":")
    .filter((dir) => path.isAbsolute(dir))
    .map((dir) => path.join(dir, name))
    .find(executable);
}

export function parseBuildRequest(line: string): BuildRequest {
  const body = JSON.parse(line) as { tool?: unknown; args?: unknown; cwd?: unknown };
  if (typeof body.tool !== "string" || !body.tool || body.tool.includes("\0")) throw new Error("命令无效");
  if (!Array.isArray(body.args) || body.args.some((item) => typeof item !== "string" || item.includes("\0"))) throw new Error("参数无效");
  if (typeof body.cwd !== "string" || !path.isAbsolute(body.cwd)) throw new Error("工作目录无效");
  return { tool: body.tool, args: body.args as string[], cwd: body.cwd };
}

/** adb 的子命令，跳过前面的全局参数。 */
export function adbCommand(args: readonly string[]): string | undefined {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (!arg.startsWith("-")) return arg;
    if (ADB_VALUE_FLAGS.has(arg)) i++;
  }
  return undefined;
}

const GUEST_HOME = "/home/cage/";
/** 启动应用、查看和结束进程的命令，参数里常写 ~/… 形式的应用路径。 */
const APP_TOOLS = new Set(["open", "pgrep", "pkill"]);

/** 虚拟机 shell 会把 ~ 展开成 /home/cage；对应到本机家目录下已共享的路径时换过去。 */
function appArgs(args: string[], shared: readonly string[], home: string): string[] {
  const end = args.indexOf("--args");
  return args.map((arg, index) => {
    if ((end >= 0 && index > end) || !arg.startsWith(GUEST_HOME)) return arg;
    try {
      return resolveShared(path.join(home, arg.slice(GUEST_HOME.length)), shared);
    } catch {
      return arg;
    }
  });
}

/** 确定本机实际执行的程序。工作目录和项目脚本必须在已添加的项目内。extra 是登记表里清单外的工具。 */
export function planBuild(request: BuildRequest, shared: readonly string[], env: NodeJS.ProcessEnv, extra: readonly string[] = []): BuildPlan {
  const cwd = resolveShared(request.cwd, shared);
  const args = APP_TOOLS.has(request.tool) ? appArgs(request.args, shared, env.HOME || os.homedir()) : request.args;
  const guestOnly = args.find((arg) => arg.startsWith(GUEST_HOME));
  if (guestOnly) throw new Error(`本机看不到虚拟机内的路径，请改用项目目录：${guestOnly}`);

  if (request.tool.includes("/")) {
    const script = resolveShared(path.resolve(cwd, request.tool), shared);
    if (!isFile(script)) throw new Error(`找不到脚本：${request.tool}`);
    // gradlew 经常没有可执行权限。
    return executable(script)
      ? { file: script, args: request.args, cwd, env }
      : { file: "/bin/sh", args: [script, ...request.args], cwd, env };
  }

  if (!ALLOWED.has(request.tool) && !extra.includes(request.tool)) {
    throw new Error(
      `不支持转到本机执行 ${request.tool}。可用：${[...ALLOWED].join("、")}，或项目内的脚本（如 ./build.sh）。需要其他编译工具时执行 mac env need ${request.tool}`,
    );
  }
  const file = which(request.tool, env.PATH ?? "");
  if (!file) throw new Error(`本机没有找到 ${request.tool}。执行 mac env need ${request.tool}，由 Cagemate 查找或经用户确认后安装`);
  const filtered = request.tool === "adb" && !ADB_SERVER_COMMANDS.has(adbCommand(request.args) ?? "");
  return { file, args, cwd, env: filtered ? { ...env, ADB_SERVER_SOCKET: `localfilesystem:${paths.adbSocket}` } : env };
}

/** 从登录 shell 的输出里取环境变量；rc 文件自己打印的内容在标记之外。 */
export function parseShellEnv(text: string): NodeJS.ProcessEnv | undefined {
  const parts = text.split(ENV_MARK);
  if (parts.length < 3) return undefined;
  const env: NodeJS.ProcessEnv = {};
  for (const entry of parts[1]!.split("\0")) {
    const at = entry.indexOf("=");
    if (at > 0) env[entry.slice(0, at)] = entry.slice(at + 1);
  }
  return env.PATH ? env : undefined;
}

function baseEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { HOME: os.homedir(), PATH: "/usr/bin:/bin:/usr/sbin:/sbin", TERM: "dumb" };
  for (const name of ["USER", "LOGNAME", "SHELL", "TMPDIR", "LANG", "SSH_AUTH_SOCK"]) {
    if (process.env[name]) env[name] = process.env[name];
  }
  return env;
}

/** 从访达启动的应用拿不到用户在 .zshrc 里配置的 PATH、JAVA_HOME，所以向登录 shell 要一份。 */
function readShellEnv(): Promise<NodeJS.ProcessEnv> {
  const base = baseEnv();
  return new Promise((resolve) => {
    const script = `printf '%s' '${ENV_MARK}'; /usr/bin/env -0; printf '%s' '${ENV_MARK}'`;
    const child = spawn(base.SHELL ?? "/bin/zsh", ["-ilc", script], { env: base, cwd: os.homedir(), detached: true, stdio: ["ignore", "pipe", "ignore"] });
    const chunks: Buffer[] = [];
    const done = () => {
      clearTimeout(timer);
      resolve(parseShellEnv(Buffer.concat(chunks).toString("utf8")) ?? base);
    };
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      done();
    }, ENV_TIMEOUT_MS);
    child.stdout.on("data", (chunk: Buffer) => chunks.push(chunk));
    child.once("error", done);
    child.once("close", done);
  });
}

const subdirs = (dir: string): string[] => {
  try {
    return fs.readdirSync(dir).filter((name) => !name.startsWith("."));
  } catch {
    return [];
  }
};

/** 补上登记过的编译环境和常见工具目录；用户自己的设置始终优先。 */
export function completeBuildEnv(source: NodeJS.ProcessEnv, home = os.homedir(), tools: readonly ToolEntry[] = []): NodeJS.ProcessEnv {
  const env = toolchainEnv(source, tools);
  const sdk = env.ANDROID_HOME || env.ANDROID_SDK_ROOT || path.join(home, "Library", "Android", "sdk");
  const extra = ["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin", "/usr/sbin", "/sbin"];
  if (fs.existsSync(sdk)) {
    env.ANDROID_HOME ||= sdk;
    env.ANDROID_SDK_ROOT ||= sdk;
    const latest = subdirs(path.join(sdk, "build-tools")).sort((a, b) => b.localeCompare(a, "en", { numeric: true }))[0];
    extra.unshift(
      path.join(sdk, "platform-tools"),
      path.join(sdk, "emulator"),
      path.join(sdk, "cmdline-tools", "latest", "bin"),
      ...(latest ? [path.join(sdk, "build-tools", latest)] : []),
    );
  }
  env.PATH = [...new Set([...(env.PATH ?? "").split(":").filter(Boolean), ...extra])].join(":");

  const jbr = "/Applications/Android Studio.app/Contents/jbr/Contents/Home";
  const jdks = [path.join(home, "Library", "Java", "JavaVirtualMachines"), "/Library/Java/JavaVirtualMachines"];
  if (!env.JAVA_HOME && !jdks.some((dir) => subdirs(dir).length > 0) && fs.existsSync(jbr)) env.JAVA_HOME = jbr;

  if (!env.DEVELOPER_DIR) {
    // xcode-select 指向命令行工具时没有 xcodebuild，改用已安装的 Xcode。
    let selected = "";
    try {
      selected = fs.readlinkSync("/var/db/xcode_select_link");
    } catch {
      // 没有设置过。
    }
    const xcode = !selected || selected.includes("CommandLineTools") ? findDeveloperDir() : undefined;
    if (xcode) env.DEVELOPER_DIR = xcode;
  }
  // CocoaPods 要求 UTF-8。
  env.LANG ||= "en_US.UTF-8";
  return env;
}

let cached: { at: number; value: Promise<NodeJS.ProcessEnv> } | undefined;

export function hostEnv(): Promise<NodeJS.ProcessEnv> {
  if (!cached || Date.now() - cached.at > ENV_TTL_MS) {
    cached = { at: Date.now(), value: readShellEnv().then((env) => completeBuildEnv(env, os.homedir(), loadRegistry().tools)) };
  }
  return cached.value;
}

/** 安装了新环境或登记表变化后，下次重新读取。 */
export function resetHostEnv(): void {
  cached = undefined;
}

function killGroup(child: ChildProcess, signal: NodeJS.Signals): void {
  if (!child.pid) return;
  try {
    process.kill(-child.pid, signal);
  } catch {
    // 已经退出。
  }
}

/** 一条连接对应一次命令。每行一个 JSON：先是请求，之后是标准输入和信号；连接断开即终止命令。 */
export function handleBuild(socket: net.Socket, context: BuildContext): void {
  let child: ChildProcess | undefined;
  let buffer = "";
  let requested = false;
  let exited = false;
  let finished = false;
  /** 对端发来过信号或已经断开。 */
  let cancelled = false;
  /** 进程启动前收到的输入。 */
  let waiting: Input[] = [];

  const send = (frame: Output): boolean => socket.destroyed || !socket.writable || socket.write(`${JSON.stringify(frame)}\n`);
  const finish = (code: number, message?: string) => {
    if (finished) return;
    finished = true;
    if (message) send({ err: Buffer.from(`[Cagemate] ${message}\n`).toString("base64") });
    send({ exit: code });
    socket.end();
  };
  const terminate = () => {
    const current = child;
    if (!current || exited) return;
    killGroup(current, "SIGTERM");
    setTimeout(() => {
      if (!exited) killGroup(current, "SIGKILL");
    }, KILL_AFTER_MS).unref();
  };

  /** 是 cagemate-config 请求；它没有子进程，收到信号就直接结束。 */
  let configuring = false;

  const apply = (input: Input) => {
    if (input.signal) {
      cancelled = true;
      if (configuring) return finish(130, "已取消，改动没有生效");
    }
    if (!child) {
      waiting.push(input);
      return;
    }
    if (input.in && child.stdin?.writable) child.stdin.write(Buffer.from(input.in, "base64"));
    if (input.eof) child.stdin?.end();
    if (SIGNALS.includes(input.signal as BuildSignal)) killGroup(child, input.signal as BuildSignal);
  };

  const start = async (line: string) => {
    const request = parseBuildRequest(line);
    // 只改宿主上的 MCP 记录，不在本机执行服务命令，不受本机构建开关限制。
    if (request.tool === "mcp") {
      if (!context.mcp) throw new Error("MCP 管理尚未就绪");
      send({ out: Buffer.from(`${await context.mcp(request.args, request.cwd)}\n`).toString("base64") });
      return finish(0);
    }
    // 同样只改宿主上的记录，修改前由用户确认。
    if (request.tool === "config") {
      if (!context.agentConfig) throw new Error("配置管理尚未就绪");
      configuring = true;
      context.keepOpen?.();
      const text = await context.agentConfig(request.args, request.cwd, () => cancelled || socket.destroyed);
      send({ out: Buffer.from(`${text}\n`).toString("base64") });
      return finish(0);
    }
    const blocked = context.blocked();
    if (blocked) throw new Error(blocked);
    if (request.tool === "env") {
      if (!context.toolchain) throw new Error("编译环境管理尚未就绪");
      context.log(`本机编译环境：${request.args.slice(0, 2).join(" ")}`);
      // 连接断开后任务继续执行，重跑同一命令即可接上。
      const reply = await context.toolchain(request.args, (text) => void send({ err: Buffer.from(text).toString("base64") }));
      if (reply.out) send({ out: Buffer.from(reply.out).toString("base64") });
      return finish(reply.code);
    }
    const plan = planBuild(request, context.shared(), await (context.env ?? hostEnv)(), customTools(loadRegistry().tools));
    // 读取环境期间开关可能已关闭，或虚拟机端已经退出。
    if (socket.destroyed || context.blocked()) return socket.destroy();
    context.log(`本机构建：${request.tool}（${plan.cwd}）`);
    const running = spawn(plan.file, plan.args, { cwd: plan.cwd, env: { ...plan.env, PWD: plan.cwd }, detached: true, stdio: ["pipe", "pipe", "pipe"] });
    child = running;
    running.stdin.on("error", () => undefined);

    let code = 1;
    let drain: NodeJS.Timeout | undefined;
    const settle = () => {
      clearTimeout(drain);
      drain = setTimeout(() => {
        // 对端读得慢时输出还没发完，不能提前结束。
        if (!socket.destroyed && (running.stdout.isPaused() || running.stderr.isPaused())) settle();
        else finish(code);
      }, DRAIN_MS);
    };
    for (const [stream, key] of [
      [running.stdout, "out"],
      [running.stderr, "err"],
    ] as const) {
      stream.on("data", (chunk: Buffer) => {
        const data = chunk.toString("base64");
        if (!send(key === "out" ? { out: data } : { err: data })) {
          stream.pause();
          socket.once("drain", () => stream.resume());
        }
        if (exited) settle();
      });
    }
    running.once("error", (err) => {
      exited = true;
      finish(127, err.message);
    });
    running.once("exit", (status, signal) => {
      exited = true;
      code = status ?? (signal ? 128 + (os.constants.signals[signal] ?? 0) : 1);
      settle();
    });
    running.once("close", () => {
      clearTimeout(drain);
      finish(code);
    });
    const queued = waiting;
    waiting = [];
    queued.forEach(apply);
  };

  socket.setEncoding("utf8");
  socket.on("data", (chunk: string) => {
    const lines = (buffer + chunk).split("\n");
    buffer = lines.pop()!;
    if (buffer.length > MAX_LINE) return socket.destroy();
    for (const line of lines) {
      if (!line) continue;
      if (!requested) {
        requested = true;
        void start(line).catch((err: Error) => finish(1, err.message));
        continue;
      }
      try {
        apply(JSON.parse(line) as Input);
      } catch {
        return socket.destroy();
      }
    }
  });
  // 虚拟机端用 eof 帧表示输入结束，从不半关闭；收到 end 就是它已经退出。
  socket.on("end", () => {
    cancelled = true;
    terminate();
  });
  socket.on("close", () => {
    cancelled = true;
    terminate();
    // 因对端读得慢而暂停的输出要放开，否则管道一直不关闭。
    child?.stdout?.resume();
    child?.stderr?.resume();
  });
  socket.on("error", () => socket.destroy());
}
