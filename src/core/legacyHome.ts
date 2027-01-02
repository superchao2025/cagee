// 从改名前的 cagee 迁移本机数据。
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { daemonAlive } from "./api";
import { loadConfig } from "./config";
import { database } from "./db";
import { paths } from "./paths";

const LEGACY_DIR = ".cagee";
const LEGACY_DATABASE = "cagee.db";

/** 旧版的守护进程或虚拟机还在使用数据目录时不能搬动。 */
async function legacyRunning(home: string): Promise<boolean> {
  if (await daemonAlive(path.join(home, "run", "control.sock"))) return true;
  let pid = 0;
  try {
    pid = Number(fs.readFileSync(path.join(home, "run", "vfkit.pid"), "utf8"));
  } catch {
    return false;
  }
  if (!(pid > 0)) return false;
  const command = spawnSync("/bin/ps", ["-o", "command=", "-p", String(pid)], { encoding: "utf8" }).stdout ?? "";
  return command.includes(path.join(home, "bin", "vfkit"));
}

/** Electron 单实例锁是指向“主机名-PID”的软链。 */
function processHolds(lock: string): boolean {
  try {
    const pid = Number(fs.readlinkSync(lock).split("-").pop());
    if (!(pid > 0)) return false;
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** 把 ~/.cagee 整个改名为新的数据目录，账号、会话和虚拟机磁盘随之保留。可重复执行。 */
export async function migrateLegacyHome(): Promise<void> {
  if (process.env.CAGEMATE_HOME) return;
  const legacy = path.join(os.homedir(), LEGACY_DIR);
  if (!fs.existsSync(paths.home) && fs.existsSync(legacy)) {
    if (await legacyRunning(legacy)) {
      throw new Error("旧版 cagee 还在运行。请先退出它（命令行守护进程执行 cage shutdown），再启动 Cagemate。");
    }
    fs.renameSync(legacy, paths.home);
  }
  const oldDatabase = path.join(paths.home, LEGACY_DATABASE);
  if (fs.existsSync(oldDatabase) && !fs.existsSync(paths.database)) {
    for (const suffix of ["-wal", "-shm", ""]) {
      if (fs.existsSync(oldDatabase + suffix)) fs.renameSync(oldDatabase + suffix, paths.database + suffix);
    }
  }
  if (!fs.existsSync(paths.database)) return;
  moveAttachmentPaths(path.join(legacy, "tmp"));
  for (const project of loadConfig().workspaces) {
    try {
      migrateProjectDir(project);
    } catch {
      // 个别项目不可写时不影响启动，脚本会在下次执行快捷操作时重新生成。
    }
  }
}

/** 对话里记录的附件路径指向数据目录下的 tmp，跟着目录改名。 */
function moveAttachmentPaths(legacyTmp: string): void {
  const from = `${legacyTmp}/`;
  database()
    .prepare("UPDATE chat_items SET data = replace(data, ?, ?) WHERE json_extract(data, '$.type') = 'user' AND instr(data, ?) > 0")
    .run(from, `${paths.tmp}/`, from);
}

const isRealDir = (dir: string): boolean => fs.lstatSync(dir, { throwIfNoEntry: false })?.isDirectory() === true;

/**
 * 项目里快捷操作生成的脚本从 .cagee 挪到 .cagemate，脚本里引用自身目录的地方一起改。
 * 项目目录虚拟机可写，这里不跟随软链。
 */
function migrateProjectDir(project: string): void {
  const from = path.join(project, LEGACY_DIR);
  const to = path.join(project, ".cagemate");
  if (!isRealDir(from) || fs.lstatSync(to, { throwIfNoEntry: false })) return;
  fs.renameSync(from, to);
  rewriteScripts(path.join(to, "scripts"));
}

function rewriteScripts(dir: string): void {
  if (!isRealDir(dir)) return;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const file = path.join(dir, entry.name);
    if (entry.isDirectory()) rewriteScripts(file);
    else if (entry.isFile() && entry.name.endsWith(".sh")) {
      const text = fs.readFileSync(file, "utf8");
      const next = text.replace(/\.cagee\b/g, ".cagemate");
      if (next !== text) fs.writeFileSync(file, next);
    }
  }
}

/** 界面状态（标签、分组折叠、外观）在 Electron 的用户目录里，目录名跟应用名走。只复制，不动旧目录。 */
export function migrateLegacyUserData(userData: string): void {
  const legacy = path.join(path.dirname(userData), "cagee");
  // 旧版开着时界面数据正在写，等它退出后再复制。
  if (processHolds(path.join(legacy, "SingletonLock"))) return;
  for (const name of ["Local Storage", "appearance.json"]) {
    const from = path.join(legacy, name);
    const to = path.join(userData, name);
    if (fs.existsSync(from) && !fs.existsSync(to)) fs.cpSync(from, to, { recursive: true });
  }
}
