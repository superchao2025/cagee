// 找到对话里提到的文件。本机只认项目目录，其余一律到虚拟机里找，不读宿主上的其他文件。
import fs from "node:fs";
import path from "node:path";
import { resolvePath, type LocatedFile } from "./chatLinks";
import { workspaceFor } from "./config";
import { existingWorkspaces } from "./files";
import { vmUri } from "./vmPath";

export const GUEST_HOME = "/home/cage";
const SEARCH_LIMIT = 40_000;
const SEARCH_DEPTH = 12;
const SKIP = new Set(["node_modules", ".git", ".gradle", ".idea", "__pycache__", ".venv", "venv", "Pods", ".next", ".cache", "DerivedData", ".dart_tool"]);

export interface LocateEnv {
  workspaces: string[];
  /** 虚拟机里这些路径的类型；虚拟机没运行时不传。 */
  guest?: (files: string[]) => Promise<Record<string, "file" | "dir">>;
  /** 改名前后的数据目录。 */
  moved?: [string, string];
}

export function absolutePath(cwd: string, file: string, moved?: [string, string]): string {
  const expanded = file === "~" ? GUEST_HOME : file.startsWith("~/") ? `${GUEST_HOME}/${file.slice(2)}` : file;
  const full = resolvePath(cwd || "/", expanded);
  if (moved && (full === moved[0] || full.startsWith(`${moved[0]}/`))) return moved[1] + full.slice(moved[0].length);
  return full;
}

const under = (file: string, root: string) => file === root || file.startsWith(`${root}/`);

function hostFile(file: string, roots: string[]): LocatedFile | undefined {
  try {
    const real = fs.realpathSync(file);
    if (!workspaceFor(real, roots)) return undefined;
    const stat = fs.statSync(real);
    if (stat.isDirectory()) return { path: real, shown: real, kind: "dir" };
    return stat.isFile() ? { path: real, shown: real, kind: "file" } : undefined;
  } catch {
    return undefined;
  }
}

const inRoots = (file: string, env: LocateEnv, roots: string[]) => [...roots, ...env.workspaces].some((root) => under(file, root));

const INDEX_TTL = 20_000;
const indexes = new Map<string, { at: number; names: Promise<Map<string, string[]>> }>();

/** 项目里按文件名归类的路径，浅的在前。 */
function indexOf(root: string): Promise<Map<string, string[]>> {
  const cached = indexes.get(root);
  if (cached && Date.now() - cached.at < INDEX_TTL) return cached.names;
  const names = (async () => {
    const map = new Map<string, string[]>();
    let queue = [root];
    let seen = 0;
    for (let depth = 0; depth < SEARCH_DEPTH && queue.length && seen < SEARCH_LIMIT; depth++) {
      const next: string[] = [];
      for (const dir of queue) {
        for (const entry of await fs.promises.readdir(dir, { withFileTypes: true }).catch(() => [])) {
          if (++seen > SEARCH_LIMIT) return map;
          if (!entry.isFile() && !entry.isDirectory()) continue;
          const full = path.join(dir, entry.name);
          const list = map.get(entry.name);
          if (list) list.push(full);
          else map.set(entry.name, [full]);
          if (entry.isDirectory() && !SKIP.has(entry.name)) next.push(full);
        }
      }
      queue = next;
    }
    return map;
  })();
  indexes.set(root, { at: Date.now(), names });
  return names;
}

const searchable = (file: string) => !!file && !file.startsWith("/") && !file.startsWith("~") && !file.startsWith("..");

function rootOf(cwd: string, roots: string[]): string | undefined {
  return cwd && fs.existsSync(cwd) ? workspaceFor(fs.realpathSync(cwd), roots) : undefined;
}

/** 批量确认哪些地址确实存在，不存在的不返回。search 时相对路径再到项目深处找。 */
export async function locateFiles(cwd: string, files: string[], env: LocateEnv, search = false): Promise<Record<string, LocatedFile>> {
  const roots = existingWorkspaces(env.workspaces);
  const found: Record<string, LocatedFile> = {};
  const remote = new Map<string, string[]>();
  for (const file of new Set(files)) {
    if (!file || file.includes("\0")) continue;
    const full = absolutePath(cwd, file, env.moved);
    if (inRoots(full, env, roots)) {
      const hit = hostFile(full, roots);
      if (hit) found[file] = hit;
    } else if (file.startsWith("/") || file.startsWith("~") || (cwd && !inRoots(cwd, env, roots))) {
      remote.set(full, [...(remote.get(full) ?? []), file]);
    }
  }
  const root = search ? rootOf(cwd, roots) : undefined;
  const rest = root ? [...new Set(files)].filter((file) => !found[file] && searchable(file)) : [];
  if (root && rest.length) {
    const names = await indexOf(root);
    for (const file of rest) {
      const tail = file.replace(/^(\.\/)+/, "").replace(/\/+$/, "");
      const hit = names.get(path.basename(tail))?.find((full) => full.endsWith(`/${tail}`));
      const located = hit && hostFile(hit, roots);
      if (located) found[file] = located;
    }
  }
  if (remote.size && env.guest) {
    const kinds = await env.guest([...remote.keys()]).catch(() => ({}) as Record<string, "file" | "dir">);
    for (const [full, names] of remote) {
      const kind = kinds[full];
      if (kind === "file" || kind === "dir") for (const name of names) found[name] = { path: vmUri(full), shown: full, kind };
    }
  }
  return found;
}

/** 只给了文件名或后半截路径时，在项目里按后缀找，浅的排前面。 */
export async function searchFiles(root: string, suffix: string, limit = 10): Promise<string[]> {
  const tail = `/${suffix.replace(/^(\.\.?\/)+/, "").replace(/\/+$/, "")}`;
  if (tail === "/") return [];
  const hits: string[] = [];
  let queue = [root];
  let seen = 0;
  for (let depth = 0; depth < SEARCH_DEPTH && queue.length && seen < SEARCH_LIMIT; depth++) {
    const next: string[] = [];
    for (const dir of queue) {
      const entries = await fs.promises.readdir(dir, { withFileTypes: true }).catch(() => []);
      for (const entry of entries) {
        seen++;
        const full = path.join(dir, entry.name);
        if (full.endsWith(tail) && (entry.isFile() || entry.isDirectory())) hits.push(full);
        if (entry.isDirectory() && !SKIP.has(entry.name)) next.push(full);
      }
      if (hits.length >= limit || seen >= SEARCH_LIMIT) return hits.slice(0, limit);
    }
    queue = next;
  }
  return hits;
}

/** 点击时找一个文件；相对路径找不到再在项目里搜。 */
export async function locateFile(cwd: string, file: string, env: LocateEnv): Promise<LocatedFile> {
  const direct = (await locateFiles(cwd, [file], env))[file];
  if (direct) return direct;
  const roots = existingWorkspaces(env.workspaces);
  const base = rootOf(cwd, roots);
  if (base && searchable(file)) {
    const hits = (await searchFiles(base, file)).flatMap((hit) => hostFile(hit, roots) ?? []);
    if (hits.length) return { ...hits[0]!, ...(hits.length > 1 ? { others: hits.map((hit) => hit.path) } : {}) };
  }
  const full = absolutePath(cwd, file, env.moved);
  if (!env.guest && !inRoots(full, env, roots)) throw new Error("虚拟机未启动，无法打开这个文件");
  throw new Error(`找不到文件：${file}`);
}
