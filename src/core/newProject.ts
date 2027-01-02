// 新建项目：在本机新建一个目录，或直接使用已有目录，再加进项目列表。
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { checkWorkspacePath, coveredBy, type Config } from "./config";
import { CONFIG_CONFLICT, CONFIG_RETRIES } from "./configRevision";
import { paths } from "./paths";
import {
  assertProjectAlias,
  findProjectGroup,
  insertProject,
  listProjectPaths,
  normalizeProjectAlias,
  setProjectAlias,
  syncProjectTree,
} from "./projectGroups";

/** create 在 dir 里新建同名文件夹；existing 直接把 dir 当作项目目录。 */
export type NewProjectMode = "create" | "existing";

export interface NewProjectInput {
  mode: NewProjectMode;
  /** 本机目录，可用 ~ 开头。 */
  dir: string;
  /** create 时是文件夹名；existing 时是显示名称，可留空。 */
  name: string;
  groupId?: string;
}

export interface NewProjectPlan {
  /** 项目目录的完整路径。 */
  path: string;
  /** 不能创建的原因，空表示可以。 */
  error: string;
  /** 保存后虚拟机是否要重启。 */
  restart: boolean;
}

export interface ProjectHost {
  config: Pick<Config, "workspaces" | "projectTree">;
  configRevision: number;
  vm: { running: boolean; workspaces: string[]; liveShares?: boolean };
}

export interface ProjectStore {
  read(): Promise<ProjectHost>;
  /** 保存后可能要等虚拟机重启完才返回。 */
  write(patch: Pick<Config, "workspaces" | "projectTree"> & { baseRevision: number }): Promise<unknown>;
}

export interface ProjectEnv {
  home: string;
  appHome: string;
}

const defaultEnv = (): ProjectEnv => ({ home: os.homedir(), appHome: paths.home });

const expand = (dir: string, home: string): string => (dir === "~" || dir.startsWith("~/") ? path.join(home, dir.slice(1)) : dir);

function isDirectory(dir: string): boolean {
  try {
    return fs.statSync(dir).isDirectory();
  } catch {
    return false;
  }
}

function existingDir(dir: string, home: string): string {
  const full = expand(dir.trim(), home);
  if (!full) throw new Error("请选择目录");
  if (!path.isAbsolute(full)) throw new Error("请填写目录的完整路径");
  if (!isDirectory(full)) throw new Error(fs.existsSync(full) ? `${full} 不是目录` : `目录不存在：${full}`);
  // native 会把大小写还原成磁盘上的写法，避免换个大小写绕过共享限制。
  return fs.realpathSync.native(full);
}

function folderName(name: string): string {
  const next = assertProjectAlias(name);
  if (!next) throw new Error("请填写项目名称");
  if (/[/\\:,"'\u0000-\u001f]/.test(next)) throw new Error("项目名称不能包含 / \\ : 逗号或引号");
  if (next.startsWith(".")) throw new Error("项目名称不能以 . 开头");
  return next;
}

function assertShareable(real: string, env: ProjectEnv): void {
  checkWorkspacePath(real, env.home, env.appHome);
  // macOS 默认不区分大小写，~/.AWS 这类还不存在的敏感目录同样拒绝。
  if (process.platform === "darwin") {
    const home = fs.realpathSync(env.home);
    const rel = path.relative(home, real);
    if (rel && !rel.startsWith("..")) {
      const [first = "", ...rest] = rel.split(path.sep);
      const lower = first.toLowerCase();
      const folded = lower === "library" ? "Library" : lower;
      if (folded !== first) checkWorkspacePath(path.join(home, folded, ...rest), env.home, env.appHome);
    }
  }
}

function resolveTarget(input: NewProjectInput, host: ProjectHost, env: ProjectEnv, seen: (target: string) => void): string {
  const base = existingDir(input.dir, env.home);
  let target = base;
  if (input.mode === "create") {
    const preview = normalizeProjectAlias(input.name);
    if (preview) seen(path.join(base, preview));
    // 还没填名称时先检查存放位置本身。
    else assertShareable(path.join(base, "project"), env);
    target = path.join(base, folderName(input.name));
    seen(target);
    assertShareable(target, env);
    if (fs.lstatSync(target, { throwIfNoEntry: false })) {
      throw new Error(isDirectory(target) ? "这里已有同名文件夹，请换个名称或改用“已有目录”" : "这里已有同名文件，请换个名称");
    }
    try {
      fs.accessSync(base, fs.constants.W_OK);
    } catch {
      throw new Error("没有权限在这个目录里新建文件夹");
    }
  } else {
    seen(target);
    assertProjectAlias(input.name);
    assertShareable(target, env);
  }
  if (host.config.workspaces.includes(target)) throw new Error("这个目录已经在项目列表里");
  return target;
}

export function planProject(input: NewProjectInput, host: ProjectHost, env = defaultEnv()): NewProjectPlan {
  let target = "";
  let error = "";
  try {
    target = resolveTarget(input, host, env, (value) => (target = value));
  } catch (err) {
    error = (err as Error).message;
  }
  return { path: target, error, restart: host.vm.running && !host.vm.liveShares && !(target && coveredBy(target, host.vm.workspaces)) };
}

const commonParent = (dirs: string[]): string => {
  const counts = new Map<string, number>();
  for (const dir of dirs) {
    const parent = path.dirname(dir);
    if (isDirectory(parent)) counts.set(parent, (counts.get(parent) ?? 0) + 1);
  }
  let best = "";
  for (const [dir, count] of counts) if (count >= (counts.get(best) ?? 0)) best = dir;
  return best;
};

/** 默认存放位置：分组里项目常用的目录、上次用过的目录、全部项目常用的目录，最后是家目录。 */
export function suggestProjectParent(config: ProjectHost["config"], groupId = "", recent = "", home = os.homedir()): string {
  const group = groupId ? findProjectGroup(syncProjectTree(config.projectTree, config.workspaces), groupId) : undefined;
  return (group && commonParent(listProjectPaths(group.children))) || (recent && isDirectory(recent) ? recent : "") || commonParent(config.workspaces) || home;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** 运行中挂载通常不到一秒；前面排着耗时的检查时不一直等。 */
const MOUNT_WAIT_MS = 10_000;

/** 配置一写进去就返回，不等虚拟机重启完；能直接挂载时等挂好再返回。 */
async function save(store: ProjectStore, target: string, alias: string, groupId: string): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    const host = await store.read();
    const { workspaces, projectTree } = host.config;
    if (workspaces.includes(target)) throw new Error("这个目录已经在项目列表里");
    const tree = setProjectAlias(insertProject(syncProjectTree(projectTree, workspaces), target, groupId || undefined), target, alias);
    let settled = false;
    const written = store.write({ workspaces: [...workspaces, target], projectTree: tree, baseRevision: host.configRevision }).then(
      () => {
        settled = true;
      },
      (err: Error) => {
        settled = true;
        return err;
      },
    );
    const saved = async () => (await store.read().catch(() => undefined))?.config.workspaces.includes(target) ?? false;
    const deadline = Date.now() + MOUNT_WAIT_MS;
    const landed = (async () => {
      while (!settled) {
        await sleep(150);
        if (settled) break;
        const now = await store.read().catch(() => undefined);
        if (!now?.config.workspaces.includes(target)) continue;
        const mounting = now.vm.running && now.vm.liveShares && !coveredBy(target, now.vm.workspaces);
        if (!mounting || Date.now() > deadline) return undefined;
      }
      return written;
    })();
    const err = await Promise.race([written, landed]);
    if (!err) return;
    // 配置已保存、只是随后的重启出错时，项目算创建成功，重启问题在状态里显示。
    if (await saved()) return;
    if (attempt >= CONFIG_RETRIES || !err.message.includes(CONFIG_CONFLICT)) throw err;
  }
}

/** 返回新项目的目录。保存失败时删掉刚建的空文件夹。 */
export async function createProject(input: NewProjectInput, store: ProjectStore, env = defaultEnv()): Promise<string> {
  const host = await store.read();
  const target = resolveTarget(input, host, env, () => undefined);
  const groupId = input.groupId ?? "";
  if (groupId && !findProjectGroup(syncProjectTree(host.config.projectTree, host.config.workspaces), groupId)) throw new Error("找不到分组");
  const create = input.mode === "create";
  const alias = create ? "" : assertProjectAlias(input.name);
  if (create) fs.mkdirSync(target);
  try {
    await save(store, target, alias === path.basename(target) ? "" : alias, groupId);
  } catch (err) {
    if (create) {
      try {
        fs.rmdirSync(target);
      } catch {
        // 里面已经有内容就留着。
      }
    }
    throw err;
  }
  return target;
}

export function parseNewProject(value: unknown): NewProjectInput {
  const raw = (value && typeof value === "object" ? value : {}) as Record<string, unknown>;
  if (raw.mode !== "create" && raw.mode !== "existing") throw new Error("新建方式无效");
  const text = (key: string) => (typeof raw[key] === "string" ? (raw[key] as string) : "");
  return { mode: raw.mode, dir: text("dir"), name: text("name"), groupId: text("groupId") };
}
