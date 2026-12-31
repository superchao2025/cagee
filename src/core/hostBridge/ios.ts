// iOS 模拟器代理：虚拟机里的 `xcrun simctl` 只能执行白名单内的子命令。
// 模拟器里的应用以本机进程运行，所以安装新应用前要在本机确认。
import { execFile, spawn, type ChildProcess } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { paths } from "../paths";
import { Connections, contains, resolveShared } from "./common";

const run = promisify(execFile);

export interface IosContext {
  blocked(): string | undefined;
  shared(): string[];
  /** 本机确认框；命令行守护进程没有界面，返回 false。 */
  confirm(title: string, detail: string): Promise<boolean>;
  developerDir?(): string | undefined;
  /** 测试替换 xcrun。 */
  xcrun?: string;
}

export interface SimctlPlan {
  args: string[];
  /** install：需要校验并复制的应用目录。 */
  app?: string;
  /** screenshot：结果写回虚拟机的路径，"-" 表示标准输出。 */
  screenshot?: string;
}

export function findDeveloperDir(apps = "/Applications"): string | undefined {
  let names: string[] = [];
  try {
    names = fs.readdirSync(apps).filter((name) => /^Xcode.*\.app$/.test(name)).sort();
  } catch {
    return undefined;
  }
  if (names.includes("Xcode.app")) names = ["Xcode.app"];
  const dir = names.length ? path.join(apps, names[0]!, "Contents", "Developer") : undefined;
  return dir && fs.existsSync(dir) ? dir : undefined;
}

const fail = (message: string): never => {
  throw new Error(message);
};

function device(value: string | undefined): string {
  if (!value || value.startsWith("-")) fail("缺少模拟器设备参数");
  return value!;
}

function exactly(args: string[], count: number, usage: string): void {
  if (args.length !== count) fail(`用法：simctl ${usage}`);
}

const LOG_FLAGS = new Set(["--info", "--debug", "--signpost", "--source", "--loss", "--backtrace"]);
const LOG_OPTIONS = new Set(["--predicate", "--process", "--style", "--level", "--type", "--color", "--last", "--start", "--end", "--timeout"]);

function logArgs(args: string[]): void {
  if (args[0] !== "show" && args[0] !== "stream") fail("只支持 log show 和 log stream");
  for (let i = 1; i < args.length; i++) {
    const arg = args[i]!;
    const name = arg.split("=")[0]!;
    if (LOG_FLAGS.has(arg)) continue;
    if (!LOG_OPTIONS.has(name)) fail(`不支持的 log 参数：${arg}`);
    if (arg === name) {
      if (args[i + 1] === undefined) fail(`log 参数缺少取值：${arg}`);
      i++;
    }
  }
}

const LAUNCH_FLAGS = /^(-w|--wait-for-debugger|--console|--console-pty|--terminate-running-process|--arch=(arm64|x86_64))$/;

/** 解析虚拟机传来的 simctl 参数，返回本机实际执行的参数。 */
export function parseSimctl(argv: string[], cwd: string): SimctlPlan {
  const [command, ...args] = argv;
  switch (command) {
    case "list": {
      const bad = args.find((arg) => arg.startsWith("-") && !["-j", "--json", "-v", "-e", "--no-escape-slashes"].includes(arg));
      if (bad) fail(`不支持的 list 参数：${bad}`);
      return { args: argv };
    }
    case "boot":
    case "shutdown":
      exactly(args, 1, `${command} <设备>`);
      device(args[0]);
      return { args: argv };
    case "bootstatus": {
      device(args[0]);
      if (args.slice(1).some((arg) => !/^-[bcd]+$/.test(arg))) fail("不支持的 bootstatus 参数");
      return { args: argv };
    }
    case "install": {
      exactly(args, 2, "install <设备> <应用.app>");
      device(args[0]);
      const app = path.resolve(cwd, args[1]!);
      if (!app.endsWith(".app")) fail("只能安装 .app 目录");
      return { args: ["install", args[0]!], app };
    }
    case "launch": {
      let at = 0;
      while (args[at]?.startsWith("-")) {
        if (!LAUNCH_FLAGS.test(args[at]!)) fail(`不支持的 launch 参数：${args[at]}`);
        at++;
      }
      device(args[at]);
      if (!args[at + 1] || args[at + 1]!.startsWith("-")) fail("缺少应用标识");
      return { args: argv };
    }
    case "terminate":
    case "appinfo":
      exactly(args, 2, `${command} <设备> <应用标识>`);
      device(args[0]);
      return { args: argv };
    case "listapps":
      exactly(args, 1, "listapps <设备>");
      device(args[0]);
      return { args: argv };
    case "openurl": {
      exactly(args, 2, "openurl <设备> <URL>");
      device(args[0]);
      const scheme = /^\s*([A-Za-z][A-Za-z0-9+.-]*):/.exec(args[1]!)?.[1]?.toLowerCase();
      if (!scheme || scheme === "file") fail("openurl 不能打开本机文件，请给出带协议的地址");
      return { args: argv };
    }
    case "io": {
      device(args[0]);
      if (args[1] !== "screenshot") fail("io 只支持 screenshot");
      const rest = args.slice(2);
      const output = rest.pop();
      if (!output || (output.startsWith("-") && output !== "-")) fail("缺少截图输出路径");
      if (rest.some((arg) => !/^--(type=(png|tiff|bmp|gif|jpeg)|display=[\w-]+|mask=(ignored|alpha|black))$/.test(arg))) {
        fail("不支持的截图参数（请用 --type=png 这种写法）");
      }
      return { args: ["io", args[0]!, "screenshot", ...rest], screenshot: output === "-" ? "-" : path.resolve(cwd, output!) };
    }
    case "spawn": {
      device(args[0]);
      if (args[1] !== "log") fail("spawn 只允许读取日志：spawn <设备> log show|stream");
      logArgs(args.slice(2));
      return { args: argv };
    }
    default:
      return fail(`cagee 不允许 simctl ${command ?? ""}。可用：list、boot、shutdown、bootstatus、install、launch、terminate、openurl、io screenshot、listapps、appinfo、spawn log`);
  }
}

const MAX_APP_BYTES = 2 * 1024 ** 3;
const MAX_APP_FILES = 50_000;

/** 对副本求摘要，同时拒绝指向应用目录之外的软链。 */
export function hashApp(root: string): string {
  const hash = crypto.createHash("sha256");
  let bytes = 0;
  let files = 0;
  const walk = (dir: string) => {
    for (const name of fs.readdirSync(dir).sort()) {
      const file = path.join(dir, name);
      const stat = fs.lstatSync(file);
      if (++files > MAX_APP_FILES) fail("应用文件过多");
      const rel = path.relative(root, file);
      if (stat.isSymbolicLink()) {
        const target = fs.readlinkSync(file);
        if (path.isAbsolute(target) || !contains(root, path.resolve(dir, target))) fail(`应用里有指向目录外的软链：${rel}`);
        hash.update(`L\0${rel}\0${target}\0`);
      } else if (stat.isDirectory()) {
        hash.update(`D\0${rel}\0`);
        walk(file);
      } else if (stat.isFile()) {
        bytes += stat.size;
        if (bytes > MAX_APP_BYTES) fail("应用超过 2GB");
        hash.update(`F\0${rel}\0${stat.mode & 0o111 ? "x" : "-"}\0${stat.size}\0`);
        hash.update(fs.readFileSync(file));
      } else fail(`应用里有不支持的文件：${rel}`);
    }
  };
  walk(root);
  return hash.digest("hex");
}

function approvedList(): string[] {
  try {
    const saved = JSON.parse(fs.readFileSync(paths.iosApproved, "utf8")) as unknown;
    return Array.isArray(saved) ? saved.filter((item): item is string => typeof item === "string") : [];
  } catch {
    return [];
  }
}

async function bundleId(app: string): Promise<string> {
  try {
    const { stdout } = await run("/usr/bin/plutil", ["-extract", "CFBundleIdentifier", "raw", path.join(app, "Info.plist")]);
    return stdout.trim();
  } catch {
    return "未知";
  }
}

/** 复制到私有目录后再确认和安装，虚拟机改不到确认过的内容。 */
async function stageApp(source: string, context: IosContext): Promise<string> {
  const real = resolveShared(source, context.shared());
  if (!fs.statSync(real).isDirectory()) fail("应用路径不是目录");
  fs.mkdirSync(paths.iosApps, { recursive: true, mode: 0o700 });
  const temp = fs.mkdtempSync(path.join(paths.iosApps, "tmp-"));
  try {
    const copy = path.join(temp, path.basename(real));
    fs.cpSync(real, copy, { recursive: true, verbatimSymlinks: true });
    const digest = hashApp(copy);
    const approved = approvedList();
    if (!approved.includes(digest)) {
      const ok = await context.confirm(
        "允许虚拟机在 iOS 模拟器安装应用？",
        `应用：${path.basename(real)}\n标识：${await bundleId(copy)}\n来源：${real}\n\n模拟器里的应用以本机进程运行，可以读取你账户下的文件。只在确认来源可信时允许。内容不变时不会再次询问。`,
      );
      if (!ok) fail("本机拒绝了安装（命令行守护进程没有确认框，请使用 cagee 应用）");
      fs.writeFileSync(paths.iosApproved, JSON.stringify([...approvedList(), digest].slice(-200)), { mode: 0o600 });
    }
    const target = path.join(paths.iosApps, digest, path.basename(real));
    fs.rmSync(path.dirname(target), { recursive: true, force: true });
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.renameSync(copy, target);
    return target;
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
}

type Frame = { out: string } | { err: string } | { file: { path: string; data: string } } | { exit: number };

async function readRequest(req: http.IncomingMessage): Promise<{ args: string[]; cwd: string }> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > 64 * 1024) fail("请求过大");
    chunks.push(chunk as Buffer);
  }
  const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { args?: unknown; cwd?: unknown };
  if (!Array.isArray(body.args) || body.args.some((item) => typeof item !== "string" || item.includes("\0"))) fail("参数无效");
  if (typeof body.cwd !== "string" || !path.isAbsolute(body.cwd)) fail("工作目录无效");
  return { args: body.args as string[], cwd: body.cwd as string };
}

/** 同一时间只弹一个确认框。 */
let installing: Promise<unknown> = Promise.resolve();

export function createIosProxy(context: IosContext, connections: Connections): http.Server {
  const server = http.createServer({ requestTimeout: 0 }, (req, res) => {
    res.writeHead(200, { "content-type": "application/x-ndjson" });
    const send = (frame: Frame) => {
      if (!res.destroyed) res.write(`${JSON.stringify(frame)}\n`);
    };
    const finish = (code: number, message?: string) => {
      if (message) send({ err: Buffer.from(`${message}\n`).toString("base64") });
      send({ exit: code });
      res.end();
    };
    let child: ChildProcess | undefined;
    let temp: string | undefined;
    const cleanup = () => {
      if (temp) fs.rmSync(temp, { recursive: true, force: true });
    };
    res.on("close", () => {
      child?.kill("SIGINT");
      cleanup();
    });

    void (async () => {
      const blocked = context.blocked();
      if (blocked) fail(blocked);
      const request = await readRequest(req);
      const plan = parseSimctl(request.args, request.cwd);
      const developerDir = (context.developerDir ?? findDeveloperDir)();
      if (!developerDir) fail("本机没有安装 Xcode，无法使用 iOS 模拟器");
      const args = [...plan.args];
      if (plan.app) {
        const staged = installing.then(() => stageApp(plan.app!, context));
        installing = staged.catch(() => undefined);
        args.push(await staged);
      }
      let shot = "";
      if (plan.screenshot) {
        temp = fs.mkdtempSync(path.join(os.tmpdir(), "cagee-shot-"));
        shot = path.join(temp, "screenshot");
        args.push(shot);
      }
      if (res.destroyed || context.blocked()) return cleanup();
      child = spawn(context.xcrun ?? "/usr/bin/xcrun", ["simctl", ...args], {
        env: { PATH: "/usr/bin:/bin", HOME: os.homedir(), DEVELOPER_DIR: developerDir! },
        cwd: "/",
        stdio: ["ignore", "pipe", "pipe"],
      });
      child.stdout!.on("data", (chunk: Buffer) => send({ out: chunk.toString("base64") }));
      child.stderr!.on("data", (chunk: Buffer) => send({ err: chunk.toString("base64") }));
      child.on("error", (err) => finish(127, err.message));
      child.on("close", (code) => {
        if (code === 0 && shot) {
          try {
            const data = fs.readFileSync(shot).toString("base64");
            send(plan.screenshot === "-" ? { out: data } : { file: { path: plan.screenshot!, data } });
          } catch {
            return finish(1, "没有生成截图");
          }
        }
        cleanup();
        finish(code ?? 1);
      });
    })().catch((err: Error) => finish(1, err.message));
  });
  server.on("connection", (socket) => connections.track(socket));
  return server;
}
