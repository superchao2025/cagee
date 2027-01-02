// 设置页“项目与目录”：与虚拟机共享的项目目录、分组和依赖缓存目录。
import { ChevronDown, ChevronRight, Folder, FolderArchive, FolderInput, FolderOpen, FolderPlus, FolderTree, Pencil, Plus, X } from "lucide";
import type { Status } from "../core/daemon";
import { groupIdOfProject, projectDisplayName, syncProjectTree, type ProjectGroupNode, type ProjectItemNode, type ProjectTreeNode } from "../core/projectGroups";
import type { NewProjectMode } from "../core/newProject";
import { h, keyed, menu, type MenuItem } from "./dom";
import { lucide, lucideButton } from "./lucideIcon";
import { openNewProject } from "./newProjectDialog";
import { button, card, chip, danger, empty, emptyLine, fold, frame, glyph, moreButton, page, row, searchBox, section, shortPath, slot, withContextMenu, type Child } from "./settingsUi";
import { addDependency, assignProjectGroup, createProjectGroup, dissolveProjectGroup, projectGroupChoices, removeDependency, removeProject, renameProjectAlias, renameProjectGroupById, showSettings, state } from "./store";

const collapsed = new Set<string>();
let query = "";
let dragging = "";

const newProject = (groupId?: string, mode: NewProjectMode = "existing") => openNewProject({ groupId, mode, stay: true, onCreated: (id) => collapsed.delete(id) });

const countOf = (nodes: ProjectTreeNode[]): number => nodes.reduce((sum, node) => sum + (node.type === "project" ? 1 : countOf(node.children)), 0);

function dropTarget(node: HTMLElement, tree: ProjectTreeNode[], groupId?: string): void {
  const accepts = () => !!dragging && (groupIdOfProject(tree, dragging) ?? "") !== (groupId ?? "");
  node.addEventListener("dragover", (event) => {
    if (!accepts()) return;
    event.preventDefault();
    node.classList.add("over");
  });
  node.addEventListener("dragleave", (event) => {
    if (!node.contains(event.relatedTarget as Node | null)) node.classList.remove("over");
  });
  node.addEventListener("drop", (event) => {
    node.classList.remove("over");
    if (!accepts()) return;
    event.preventDefault();
    assignProjectGroup(dragging, groupId);
    dragging = "";
  });
}

function indent(node: HTMLElement, depth: number): HTMLElement {
  node.style.setProperty("--depth", String(depth));
  return node;
}

function projectRow(tree: ProjectTreeNode[], item: ProjectItemNode, depth: number): HTMLElement {
  const choices = projectGroupChoices();
  const current = groupIdOfProject(tree, item.path) ?? "";
  const move = lucideButton(FolderInput, "移到分组", () =>
    menu(
      move,
      choices.map((choice) => ({ label: choice.label, checked: (choice.id ?? "") === current, action: () => assignProjectGroup(item.path, choice.id) })),
      false,
      choices.length > 8,
    ),
  );
  const items = (): MenuItem[] => [
    { label: "修改别名", action: () => void renameProjectAlias(item.path) },
    ...(choices.length > 1 ? [{ label: "移到分组…", action: () => move.click() }] : []),
    danger("从列表移除", () => removeProject(item.path)),
  ];
  const node = row({
    icon: glyph(Folder),
    title: projectDisplayName(tree, item.path),
    desc: h("div", { class: "set-desc clip", textContent: shortPath(item.path), title: item.path }),
    controls: [h("span", { class: "set-hover" }, lucideButton(Pencil, "修改别名", () => void renameProjectAlias(item.path)), choices.length > 1 && move), moreButton(items)],
    class: "set-tree-row",
  });
  node.addEventListener("dblclick", (event) => {
    if (!(event.target as Element).closest("button")) void renameProjectAlias(item.path);
  });
  node.draggable = choices.length > 1;
  node.addEventListener("dragstart", (event) => {
    dragging = item.path;
    event.dataTransfer?.setData("text/plain", item.path);
    node.classList.add("dragging");
    node.closest(".set-card")?.classList.toggle("can-ungroup", !!current);
  });
  node.addEventListener("dragend", () => {
    dragging = "";
    node.classList.remove("dragging");
    node.closest(".set-card")?.classList.remove("can-ungroup");
  });
  return indent(withContextMenu(node, items), depth);
}

function groupRows(tree: ProjectTreeNode[], group: ProjectGroupNode, depth: number, repaint: () => void): HTMLElement[] {
  const open = !collapsed.has(group.id);
  const items = (): MenuItem[] => [
    { label: "新建项目", action: () => newProject(group.id, "create") },
    { label: "克隆 Git 项目", action: () => newProject(group.id, "clone") },
    { label: "添加已有目录", action: () => newProject(group.id) },
    ...(depth < 2 ? [{ label: "新建子分组", action: () => void createProjectGroup(group.id) }] : []),
    { label: "重命名", action: () => void renameProjectGroupById(group.id, group.name) },
    danger("解散分组", () => dissolveProjectGroup(group.id, group.name)),
  ];
  const node = row({
    icon: h("span", { class: "set-tree-lead" }, lucide(open ? ChevronDown : ChevronRight), lucide(open ? FolderOpen : Folder)),
    title: group.name,
    badges: [h("span", { class: "set-note", textContent: String(countOf(group.children)) })],
    controls: [h("span", { class: "set-hover" }, lucideButton(Plus, "在这里添加项目", () => newProject(group.id))), moreButton(items)],
    class: "set-tree-row group",
  });
  node.tabIndex = 0;
  node.setAttribute("aria-expanded", String(open));
  const flip = () => {
    if (open) collapsed.add(group.id);
    else collapsed.delete(group.id);
    repaint();
  };
  node.onclick = flip;
  node.onkeydown = (event) => {
    if (event.target === node && (event.key === "Enter" || event.key === " ")) {
      event.preventDefault();
      flip();
    }
  };
  dropTarget(node, tree, group.id);
  const head = indent(withContextMenu(node, items), depth);
  if (!open) return [head];
  if (!group.children.length) {
    const hint = indent(h("div", { class: "set-row set-tree-row set-tree-hint", textContent: "空分组，可以把项目拖到分组上" }), depth + 1);
    dropTarget(hint, tree, group.id);
    return [head, hint];
  }
  return [head, ...treeRows(tree, group.children, depth + 1, repaint)];
}

function treeRows(tree: ProjectTreeNode[], nodes: ProjectTreeNode[], depth: number, repaint: () => void): HTMLElement[] {
  return nodes.flatMap((node) => (node.type === "project" ? [projectRow(tree, node, depth)] : groupRows(tree, node, depth, repaint)));
}

const flatten = (nodes: ProjectTreeNode[]): ProjectItemNode[] => nodes.flatMap((node) => (node.type === "project" ? [node] : flatten(node.children)));

function list(): HTMLElement {
  const config = state.status!.config;
  const tree = syncProjectTree(config.projectTree, config.workspaces);
  const box = card();
  const paint = () => {
    if (query) {
      const found = flatten(tree).filter((item) => `${item.alias ?? ""} ${item.path}`.toLowerCase().includes(query));
      box.replaceChildren(...(found.length ? found.map((item) => projectRow(tree, item, 0)) : [emptyLine("没有匹配的项目")]));
      return;
    }
    const ungroup = h("div", { class: "set-ungroup", textContent: "拖到这里移出分组" });
    dropTarget(ungroup, tree);
    box.replaceChildren(...treeRows(tree, tree, 0, paint), ungroup);
  };
  paint();
  return box;
}

function cacheCard(status: Status): HTMLElement {
  const hostBuild = status.config.hostBridge.hostBuild;
  const auto = hostBuild ? (status.suggestedDependencies ?? []) : [];
  const manual = (status.config.dependencies ?? []).filter((dir) => !auto.includes(dir));
  const dirRow = (dir: string, control: Child) =>
    row({ icon: glyph(FolderArchive), title: dir.split("/").filter(Boolean).pop() ?? dir, desc: h("div", { class: "set-desc clip", textContent: shortPath(dir), title: dir }), controls: [control] });
  return section(
    "缓存目录",
    {
      note: "供 Agent 查阅依赖源码",
      info: "按原路径挂进虚拟机，供 Agent 查阅依赖源码，不会出现在项目列表里。开启“在 Mac 上编译和安装”时，本机已有的依赖缓存和 SDK 目录自动挂载；其他目录可以手动添加。不要添加含账号密钥的配置目录。添加或移除后会自动重启虚拟机。",
      actions: [button("添加目录", () => void addDependency(), { small: true, icon: Plus })],
    },
    card(
      ...manual.map((dir) => dirRow(dir, lucideButton(X, "移除", () => removeDependency(dir)))),
      auto.length > 0 && fold("auto-deps", `${auto.length} 个自动挂载的目录`, () => auto.map((dir) => dirRow(dir, chip("自动")))),
      auto.length + manual.length === 0 &&
        (hostBuild
          ? emptyLine("还没有挂载目录")
          : row({
              title: "还没有挂载目录",
              desc: "开启“在 Mac 上编译和安装”后会自动挂载常见的依赖缓存",
              controls: [button("去设置", () => showSettings("build", "host"), { small: true })],
            })),
    ),
  );
}

export function renderProjectsTab(body: HTMLElement, status: Status): void {
  const { workspaces, projectTree, dependencies, hostBridge } = status.config;
  const live = !!status.vm.liveShares;
  const running = status.vm.running;
  const at = frame(body, `projects:${live}:${running}`, () =>
    page(
      "项目与目录",
      live ? "与虚拟机共享的目录。新增或移除项目后立即生效" : running ? "与虚拟机共享的目录。新增或移除后虚拟机会自动重启" : "与虚拟机共享的目录",
      [button("新建分组", () => void createProjectGroup(), { icon: FolderPlus }), button("添加已有目录", () => newProject(), { icon: FolderOpen }), button("新建项目", () => newProject(undefined, "create"), { icon: Plus, primary: true })],
      slot("list"),
      slot("cache"),
    ),
  );
  keyed(at("list"), [workspaces, projectTree], () => {
    const tree = syncProjectTree(projectTree, workspaces);
    if (!tree.length) {
      return [section("项目目录", {}, card(empty(FolderTree, "还没有项目", "添加一个目录后，虚拟机里的 Agent 就能在里面工作", button("新建项目", () => newProject(undefined, "create"), { icon: Plus, primary: true }))))];
    }
    if (workspaces.length <= 6) query = "";
    const holder = h("div", {}, list());
    const search = workspaces.length > 6 && searchBox("搜索项目", query, (value) => {
      query = value;
      holder.replaceChildren(list());
    });
    return [
      section(
        "项目目录",
        {
          note: `${workspaces.length} 个`,
          info: `${live ? "项目目录新增或移除后立即生效，不用重启虚拟机。" : running ? "项目目录新增或移除后会自动重启虚拟机，正在运行的会话会中断。" : ""}分组只整理左侧列表，最多嵌套两层，不会改变共享范围。别名只改显示名称，不改目录。双击项目可以改别名，拖到分组上可以移动。`,
          actions: [search],
        },
        holder,
      ),
    ];
  });
  keyed(at("cache"), [hostBridge.hostBuild, dependencies, status.suggestedDependencies], () => [cacheCard(status)]);
}
