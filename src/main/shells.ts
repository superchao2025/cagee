// 底部命令行：虚拟机内经 ssh 打开登录 shell，Mac 上打开用户自己的登录 shell。与会话终端分开管理。
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import * as pty from "node-pty";
import { GENERAL_AGENT_DIR } from "../core/quickActions";
import { quote, sshArgs } from "../core/vm/ssh";

export type ShellWhere = "vm" | "mac";

export interface ShellRequest {
  where: ShellWhere;
  /** 项目目录，或通用 Agent 的目录。 */
  cwd: string;
  cols: number;
  rows: number;
}

export interface ShellInfo {
  id: string;
  where: ShellWhere;
  cwd: string;
  /** shell 程序名。 */
  name: string;
  /** 同一项目、同一位置内的序号。 */
  seq: number;
  running: boolean;
  exitCode: number | null;
}

export type ShellEvent = { type: "data"; id: string; data: string } | { type: "list"; shells: ShellInfo[] };

export interface ShellRoots {
  workspaces: string[];
  mounted: string[];
  vmRunning: boolean;
}

/** 校验请求并给出 shell 的起始目录。界面只能指定位置和已添加的项目。 */
export function shellDirectory(request: Pick<ShellRequest, "where" | "cwd">, roots: ShellRoots): string {
  if (request.where !== "vm" && request.where !== "mac") throw new Error("命令行位置只能是虚拟机或 Mac");
  const general = request.cwd === GENERAL_AGENT_DIR;
  if (!general && !roots.workspaces.includes(request.cwd)) throw new Error("只能在已添加的项目里打开命令行");
  // 通用 Agent 的目录只在虚拟机里。
  if (request.where === "mac") return general ? os.homedir() : request.cwd;
  if (!roots.vmRunning) throw new Error("虚拟机未启动");
  if (general) return request.cwd;
  const real = fs.realpathSync(request.cwd);
  if (!roots.mounted.some((root) => real === root || real.startsWith(`${root}/`))) throw new Error("这个项目还没有挂载到虚拟机");
  return real;
}

function macEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined && !key.startsWith("ELECTRON_")) env[key] = value;
  }
  env.TERM = "xterm-256color";
  // 从访达启动时没有语言设置，中文会显示成问号。
  env.LANG ??= "en_US.UTF-8";
  return env;
}

interface Shell {
  info: ShellInfo;
  output: string;
  pty?: pty.IPty;
}

const SCROLLBACK = 200_000;

export class Shells {
  private items = new Map<string, Shell>();

  constructor(
    private emit: (event: ShellEvent) => void,
    private roots: () => Promise<ShellRoots>,
  ) {}

  list(): ShellInfo[] {
    return [...this.items.values()].map((item) => item.info);
  }

  output(id: string): string {
    return this.items.get(id)?.output ?? "";
  }

  async open(request: ShellRequest): Promise<string> {
    const dir = shellDirectory(request, await this.roots());
    const shell = process.env.SHELL || "/bin/zsh";
    const size = { name: "xterm-256color", cols: Math.max(2, request.cols), rows: Math.max(2, request.rows) };
    const child =
      request.where === "vm"
        ? pty.spawn("/usr/bin/ssh", [...sshArgs(["-tt", "-o", "BatchMode=yes"]), `cd ${quote(dir)} && exec bash -l`], {
            ...size,
            env: { PATH: "/usr/bin:/bin", HOME: process.env.HOME ?? "", TERM: "xterm-256color" },
          })
        : pty.spawn(shell, ["-l"], { ...size, cwd: dir, env: macEnv() });
    const seq = Math.max(0, ...this.list().filter((item) => item.cwd === request.cwd && item.where === request.where).map((item) => item.seq)) + 1;
    const item: Shell = {
      info: {
        id: randomUUID(),
        where: request.where,
        cwd: request.cwd,
        name: request.where === "vm" ? "bash" : path.basename(shell),
        seq,
        running: true,
        exitCode: null,
      },
      output: "",
      pty: child,
    };
    this.items.set(item.info.id, item);
    child.onData((data) => this.write(item, data));
    child.onExit(({ exitCode }) => {
      item.pty = undefined;
      // 已经关掉的标签不再通知。
      if (this.items.get(item.info.id) !== item) return;
      item.info.running = false;
      item.info.exitCode = exitCode;
      this.write(item, `\r\n\x1b[90m[cagemate] 命令行已退出（退出码 ${exitCode}）\x1b[0m\r\n`);
      this.changed();
    });
    this.changed();
    return item.info.id;
  }

  input(id: string, data: string): void {
    this.items.get(id)?.pty?.write(data);
  }

  resize(id: string, cols: number, rows: number): void {
    if (cols < 2 || rows < 2) return;
    this.items.get(id)?.pty?.resize(cols, rows);
  }

  close(id: string): void {
    const item = this.items.get(id);
    if (!item) return;
    this.items.delete(id);
    item.pty?.kill("SIGHUP");
    this.changed();
  }

  /** 应用退出时结束全部；虚拟机重启时只结束虚拟机里的。 */
  closeAll(where?: ShellWhere): void {
    for (const item of this.list()) if (!where || item.where === where) this.close(item.id);
  }

  private write(item: Shell, data: string): void {
    item.output = (item.output + data).slice(-SCROLLBACK);
    this.emit({ type: "data", id: item.info.id, data });
  }

  private changed(): void {
    this.emit({ type: "list", shells: this.list() });
  }
}
