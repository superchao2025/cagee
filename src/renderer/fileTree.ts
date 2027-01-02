// 右侧文件列表：当前项目的目录树和右键操作。
import { PanelRightClose, RotateCw } from "lucide";
import type { FileEntry, FileListing } from "../core/files";
import { projectDisplayName, syncProjectTree } from "../core/projectGroups";
import { GENERAL_AGENT_DIR } from "../core/quickActions";
import { VM_ROOT, isVmPath, vmPathOf } from "../core/vmPath";
import { $, askText, h, icon, keyed, menu, toast, type MenuItem } from "./dom";
import { errorText } from "./fileEditor";
import { lucideButton } from "./lucideIcon";
import { changed, state } from "./store";
import { inside } from "./workspaceState";

export interface TreeHandlers {
  open: (path: string) => void;
  renamed: (from: string, to: string) => void;
  removed: (path: string) => void;
  collapse: () => void;
}

const saved = JSON.parse(localStorage.getItem("files") ?? "{}") as { expanded?: string[] };

const tree = {
  expanded: new Set(saved.expanded ?? []),
  listings: new Map<string, FileListing>(),
  errors: new Map<string, string>(),
  loadedAt: 0,
  loadedFor: "",
  busy: false,
  revealed: "",
};

let handlers: TreeHandlers;

function persist(): void {
  localStorage.setItem("files", JSON.stringify({ expanded: [...tree.expanded] }));
}

function projectName(dir: string): string {
  const config = state.status?.config;
  if (!config) return dir.split("/").filter(Boolean).pop() ?? dir;
  return projectDisplayName(syncProjectTree(config.projectTree, config.workspaces), dir);
}

/** 从项目根到文件所在目录。 */
function ancestors(root: string, file: string): string[] {
  if (!inside(file, root)) return [];
  const dirs = [root];
  const rest = file.slice(root.length).split("/").filter(Boolean);
  rest.pop();
  let current = root;
  for (const part of rest) {
    current = `${current}/${part}`;
    dirs.push(current);
  }
  return dirs;
}

async function loadDir(dir: string): Promise<void> {
  try {
    const listing = await window.cage.files.list(dir);
    tree.listings.set(dir, listing);
    tree.errors.delete(dir);
  } catch (err) {
    tree.errors.set(dir, errorText(err));
  }
}

async function loadTree(root: string, force = false): Promise<void> {
  if (tree.busy) return;
  // 虚拟机目录经 ssh 读取，刷新得慢一些。
  const interval = isVmPath(root) ? 10_000 : 2_000;
  if (!force && tree.loadedFor === root && Date.now() - tree.loadedAt < interval) return;
  tree.busy = true;
  try {
    tree.expanded.add(root);
    const dirs = [...tree.expanded].filter((dir) => inside(dir, root));
    // 虚拟机目录逐个读，不在一条 ssh 连接上开太多会话。
    if (isVmPath(root)) for (const dir of dirs) await loadDir(dir);
    else await Promise.all(dirs.map(loadDir));
    tree.loadedAt = Date.now();
    tree.loadedFor = root;
    persist();
  } finally {
    tree.busy = false;
    changed();
  }
}

function refresh(root: string): void {
  tree.listings.clear();
  void loadTree(root, true);
}

async function toggleDir(dir: string): Promise<void> {
  if (tree.expanded.has(dir)) tree.expanded.delete(dir);
  else {
    tree.expanded.add(dir);
    await loadDir(dir);
  }
  persist();
  changed();
}

function openEntry(entry: FileEntry): void {
  if (entry.kind === "dir") void toggleDir(entry.path);
  else if (entry.kind === "file") handlers.open(entry.path);
  else toast("这个项目无法打开");
}

async function renameEntry(root: string, entry: FileEntry): Promise<void> {
  const name = await askText("重命名", "新名称", entry.name, 255);
  if (!name || name === entry.name) return;
  const next = await window.cage.files.rename(entry.path, name);
  handlers.renamed(entry.path, next);
  refresh(root);
}

function fileMenu(event: MouseEvent, root: string, entry: FileEntry): void {
  event.preventDefault();
  event.stopPropagation();
  const fail = (err: unknown) => toast(errorText(err));
  const guest = isVmPath(entry.path);
  const copy = (text: string, done: string) => void window.cage.files.copyText(text).then(() => toast(done)).catch(fail);
  const items: MenuItem[] = [
    { label: "复制完整路径", action: () => copy(vmPathOf(entry.path), "已复制完整路径") },
  ];
  if (!guest) {
    items.push({
      label: "复制相对路径",
      action: () =>
        void window.cage.files
          .relative(entry.path)
          .then((value) => copy(value, "已复制相对路径"))
          .catch(fail),
    });
  }
  items.push(
    {
      label: entry.kind === "dir" ? "复制文件夹" : "复制文件",
      action: () =>
        void window.cage.files
          .duplicate(entry.path)
          .then(() => {
            refresh(root);
            toast("已复制");
          })
          .catch(fail),
    },
    { label: "重命名", action: () => void renameEntry(root, entry).catch(fail) },
  );
  if (!guest) items.push({ label: "在访达中显示", action: () => void window.cage.files.reveal(entry.path).catch(fail) });
  items.push({
    label: "删除",
    action: () => {
      if (!confirm(guest ? `删除虚拟机里的 ${vmPathOf(entry.path)}？` : `删除 ${entry.name}？`)) return;
      void window.cage.files
        .remove(entry.path)
        .then(() => {
          handlers.removed(entry.path);
          refresh(root);
        })
        .catch(fail);
    },
  });
  menu(event.currentTarget as HTMLElement, items, false, false, { x: event.clientX, y: event.clientY });
}

function treeRow(root: string, entry: FileEntry, depth: number, active: string): HTMLElement {
  const open = entry.kind === "dir" && tree.expanded.has(entry.path);
  const twist =
    entry.kind === "dir"
      ? h("span", { class: open ? "tree-twist open" : "tree-twist" }, icon("chevron"))
      : h("span", { class: "tree-twist placeholder" });
  const row = h(
    "div",
    {
      class: entry.path === active ? "file-row active" : "file-row",
      title: vmPathOf(entry.path),
      onclick: () => openEntry(entry),
      oncontextmenu: (event: MouseEvent) => fileMenu(event, root, entry),
    },
    twist,
    icon(entry.kind === "dir" ? "folder" : "file"),
    h("span", { class: "label", textContent: entry.name }),
  );
  row.style.paddingLeft = `${8 + depth * 12}px`;
  return row;
}

function treeNote(text: string, depth: number, kind: "muted" | "error"): HTMLElement {
  const node = h("div", { class: `tree-note ${kind}`, textContent: text });
  node.style.paddingLeft = `${20 + depth * 12}px`;
  return node;
}

function treeNodes(root: string, dir: string, depth: number, active: string): HTMLElement[] {
  const error = tree.errors.get(dir);
  if (error) return [treeNote(error, depth, "error")];
  const listing = tree.listings.get(dir);
  if (!listing) return [treeNote("正在读取…", depth, "muted")];
  if (!listing.entries.length) return [treeNote("空目录", depth, "muted")];
  const rows = listing.entries.flatMap((entry) => {
    const row = treeRow(root, entry, depth, active);
    if (entry.kind === "dir" && tree.expanded.has(entry.path)) return [row, ...treeNodes(root, entry.path, depth + 1, active)];
    return [row];
  });
  if (listing.truncated) rows.push(treeNote(`条目过多，只显示前 ${listing.entries.length} 个`, depth, "muted"));
  return rows;
}

/** activeFile 是当前文件标签的路径，切换时展开它的上级目录。 */
export function renderFileTree(scope: string, activeFile: string, next: TreeHandlers): void {
  handlers = next;
  const general = scope === GENERAL_AGENT_DIR;
  // 通用 Agent 不属于某个项目，展示整个虚拟机。
  const root = general ? VM_ROOT : scope;
  const stopped = general && !state.status?.vm.running;
  if (activeFile && activeFile !== tree.revealed) {
    for (const dir of ancestors(root, activeFile)) tree.expanded.add(dir);
    tree.loadedAt = 0;
  }
  tree.revealed = activeFile;
  keyed($("files-side-head"), [scope, state.status?.config.projectTree], () => [
    h("span", { class: "label", textContent: general ? "虚拟机 /" : scope ? projectName(scope) : "文件" }),
    h(
      "span",
      { class: "ws-head-actions" },
      root && lucideButton(RotateCw, "刷新", () => refresh(root)),
      lucideButton(PanelRightClose, "收起文件列表（Cmd+Option+B）", () => handlers.collapse()),
    ),
  ]);
  const list = $("files-list");
  const top = list.scrollTop;
  keyed(list, [scope, activeFile, [...tree.expanded], [...tree.listings.entries()], [...tree.errors.entries()], !!state.status, stopped], () => {
    const note = (textContent: string, className = "muted") => [h("p", { class: `${className} files-empty compact`, textContent })];
    if (!state.status) return note("守护进程未连接");
    if (stopped) return note("虚拟机未启动");
    if (!root) return note("点击左侧项目查看文件");
    if (tree.errors.get(root)) return note(tree.errors.get(root)!, "error");
    if (!tree.listings.get(root)) return note("正在读取目录…");
    return treeNodes(root, root, 0, activeFile);
  });
  list.scrollTop = top;
  if (root && state.status && !stopped) void loadTree(root, !tree.listings.has(root) && !tree.errors.has(root));
}
