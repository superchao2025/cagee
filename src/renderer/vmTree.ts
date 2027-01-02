// 把进程列表收成父子树，供虚拟机页折叠展示。

export interface TreeProc {
  pid: number;
  ppid: number;
  name: string;
  command: string;
  user: string;
  cpu: number;
  rssBytes: number;
  elapsedSec: number;
  sessionId?: string;
  agent?: string;
}

export interface ProcTreeNode<T extends TreeProc = TreeProc> {
  proc: T;
  children: ProcTreeNode<T>[];
  descendants: number;
  cpu: number;
  rssBytes: number;
}

export interface ProcTreeRow<T extends TreeProc = TreeProc> {
  node: ProcTreeNode<T>;
  depth: number;
  open: boolean;
}

export type TreeSortKey = "name" | "session" | "pid" | "user" | "cpu" | "rssBytes" | "elapsedSec";

/** 会话监督进程：命令行里带 run.js，并且已经关联到会话。 */
export function isSessionRoot(proc: Pick<TreeProc, "command" | "sessionId">): boolean {
  return !!proc.sessionId && /(?:^|\/)run\.js(?:\s|$)/.test(proc.command);
}

/** 搜索命中子进程时，把祖先一并留下，避免树被拆散。 */
export function withAncestors<T extends TreeProc>(all: T[], matched: T[]): T[] {
  const byPid = new Map(all.map((proc) => [proc.pid, proc]));
  const keep = new Set(matched.map((proc) => proc.pid));
  for (const proc of matched) {
    let ppid = proc.ppid;
    const seen = new Set<number>();
    // init 不会成为树里的父节点，不必带上。
    while (ppid > 1 && !seen.has(ppid)) {
      seen.add(ppid);
      const parent = byPid.get(ppid);
      if (!parent || (parent.sessionId ?? "") !== (proc.sessionId ?? "")) break;
      keep.add(parent.pid);
      if (isSessionRoot(parent)) break;
      ppid = parent.ppid;
    }
  }
  return all.filter((proc) => keep.has(proc.pid));
}

function summarize<T extends TreeProc>(node: ProcTreeNode<T>): void {
  node.descendants = 0;
  node.cpu = node.proc.cpu;
  node.rssBytes = node.proc.rssBytes;
  for (const child of node.children) {
    summarize(child);
    node.descendants += 1 + child.descendants;
    node.cpu += child.cpu;
    node.rssBytes += child.rssBytes;
  }
  node.cpu = Math.round(node.cpu * 10) / 10;
}

function sameTree<T extends TreeProc>(parent: ProcTreeNode<T>, node: ProcTreeNode<T>): boolean {
  // init 直接拉起的系统服务各自成行，否则整页会收成一个 systemd。
  if (parent === node || parent.proc.pid === 1) return false;
  return (parent.proc.sessionId ?? "") === (node.proc.sessionId ?? "");
}

/** 按 PPID 建树。会话进程单独成树，不挂到 sshd 这类系统父进程下面。 */
export function buildProcForest<T extends TreeProc>(list: T[]): ProcTreeNode<T>[] {
  const nodes = new Map<number, ProcTreeNode<T>>();
  for (const proc of list) {
    nodes.set(proc.pid, { proc, children: [], descendants: 0, cpu: proc.cpu, rssBytes: proc.rssBytes });
  }
  const roots: ProcTreeNode<T>[] = [];
  for (const node of nodes.values()) {
    const parent = nodes.get(node.proc.ppid);
    if (parent && sameTree(parent, node)) parent.children.push(node);
    else roots.push(node);
  }
  for (const root of roots) summarize(root);
  return roots;
}

/** 平铺列表：每个进程各占一行，数值只算自身。 */
export function buildProcList<T extends TreeProc>(list: T[]): ProcTreeNode<T>[] {
  return list.map((proc) => ({ proc, children: [], descendants: 0, cpu: proc.cpu, rssBytes: proc.rssBytes }));
}

function sortValue<T extends TreeProc>(
  node: ProcTreeNode<T>,
  key: TreeSortKey,
  sessionKey: (proc: T) => string,
  nameKey: (proc: T) => string,
): string | number {
  if (key === "session") return sessionKey(node.proc);
  if (key === "name") return nameKey(node.proc);
  if (key === "cpu") return node.cpu;
  if (key === "rssBytes") return node.rssBytes;
  return node.proc[key];
}

/** 数值相同时会话进程在前，其次内存大的在前，最后按 PID，避免行来回跳动。 */
function tieBreak<T extends TreeProc>(a: ProcTreeNode<T>, b: ProcTreeNode<T>): number {
  return Number(!!b.proc.sessionId) - Number(!!a.proc.sessionId) || b.rssBytes - a.rssBytes || a.proc.pid - b.proc.pid;
}

export function sortProcForest<T extends TreeProc>(
  nodes: ProcTreeNode<T>[],
  key: TreeSortKey,
  dir: number,
  sessionKey: (proc: T) => string,
  nameKey: (proc: T) => string = (proc) => proc.name,
): void {
  nodes.sort((a, b) => {
    const left = sortValue(a, key, sessionKey, nameKey);
    const right = sortValue(b, key, sessionKey, nameKey);
    // 没有关联会话的进程不论升降序都排在后面。
    if (key === "session" && !left !== !right) return left ? -1 : 1;
    const order =
      typeof left === "string" && typeof right === "string" ? left.localeCompare(right) : (left as number) - (right as number);
    return order * dir || tieBreak(a, b);
  });
  for (const node of nodes) sortProcForest(node.children, key, dir, sessionKey, nameKey);
}

/** 所有带子进程的节点。 */
export function branchPids<T extends TreeProc>(nodes: ProcTreeNode<T>[]): number[] {
  return nodes.flatMap((node) => (node.children.length ? [node.proc.pid, ...branchPids(node.children)] : []));
}

export function flattenProcForest<T extends TreeProc>(
  roots: ProcTreeNode<T>[],
  isOpen: (node: ProcTreeNode<T>) => boolean,
  depth = 0,
): ProcTreeRow<T>[] {
  const rows: ProcTreeRow<T>[] = [];
  for (const node of roots) {
    const open = node.children.length > 0 && isOpen(node);
    rows.push({ node, depth, open });
    if (open) rows.push(...flattenProcForest(node.children, isOpen, depth + 1));
  }
  return rows;
}

export function findProcNode<T extends TreeProc>(nodes: ProcTreeNode<T>[], pid: number): ProcTreeNode<T> | undefined {
  for (const node of nodes) {
    if (node.proc.pid === pid) return node;
    const found = findProcNode(node.children, pid);
    if (found) return found;
  }
  return undefined;
}

export function subtreePids<T extends TreeProc>(node: ProcTreeNode<T>): number[] {
  return [node.proc.pid, ...node.children.flatMap((child) => subtreePids(child))];
}

/** 搜索时展开通往命中进程的路径。 */
export function openMatchingBranches<T extends TreeProc>(
  roots: ProcTreeNode<T>[],
  matched: Set<number>,
): Set<number> {
  const open = new Set<number>();
  const walk = (node: ProcTreeNode<T>): boolean => {
    let hit = matched.has(node.proc.pid);
    for (const child of node.children) {
      if (walk(child)) hit = true;
    }
    if (hit && node.children.length) open.add(node.proc.pid);
    return hit;
  };
  for (const root of roots) walk(root);
  return open;
}
