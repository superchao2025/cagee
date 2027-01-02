// 左侧栏：浏览器、网络检查、账号与设置入口，通用 Agent 和项目树。会话在右侧工作区里管理。
import { Box, ChevronDown, Folder, FolderOpen, GitBranch, Pencil, Play, Plus, Trash2 } from "lucide";
import type { NewProjectMode } from "../core/newProject";
import { GENERAL_AGENT_DIR, GENERAL_AGENT_NAME } from "../core/quickActions";
import {
  listProjectGroups,
  listProjectPaths,
  projectDisplayName,
  syncProjectTree,
  type ProjectGroupNode,
  type ProjectTreeNode,
} from "../core/projectGroups";
import type { TerminalInfo } from "../main/terminals";
import { chatStatus, scopeConversations } from "./chatView";
import { $, h, icon, keyed, menu, type IconName, type MenuItem } from "./dom";
import { openGitDialog } from "./gitDialog";
import { lucide, lucideButton } from "./lucideIcon";
import { openNewProject } from "./newProjectDialog";
import { openRunMenu } from "./runMenu";
import { newSessionMenu } from "./sessionActions";
import {
  changed,
  closeTerminal,
  createProjectGroup,
  displaySessionTitle,
  dissolveProjectGroup,
  editProject,
  focusTerminal,
  moveProjectFolder,
  removeProject,
  renameProjectGroupById,
  show,
  state,
  toolClass,
  toolName,
  toolTag,
} from "./store";
import { currentProject, selectProject } from "./workspaceView";
import { scopeTerminals } from "./workspaceState";

const collapsedGroups = new Set<string>(JSON.parse(localStorage.getItem("collapsedGroups") ?? "[]") as string[]);

const basename = (dir: string): string => dir.split("/").filter(Boolean).pop() ?? dir;

function currentTree(): ProjectTreeNode[] {
  const config = state.status?.config;
  return config ? syncProjectTree(config.projectTree, config.workspaces) : [];
}

function persistCollapsedGroups(): void {
  localStorage.setItem("collapsedGroups", JSON.stringify([...collapsedGroups]));
}

function openProject(scope: string): void {
  selectProject(scope);
  show("workspace");
}

const isActive = (scope: string): boolean => state.view === "workspace" && currentProject() === scope;

/** 项目里终端会话和对话的汇总状态。 */
interface ScopeStatus {
  warn: boolean;
  busy: boolean;
}

function scopeStatus(scope: string): ScopeStatus {
  const terminals = scopeTerminals(scope);
  const chats = scopeConversations(scope).flatMap((item) => chatStatus(item.chainId) ?? []);
  return {
    warn: terminals.some((item) => item.limit || item.limitWait) || chats.some((item) => item.waiting),
    busy: terminals.some((item) => item.busy) || chats.some((item) => item.busy),
  };
}

function mergeStatus(list: ScopeStatus[]): ScopeStatus {
  return {
    warn: list.some((item) => item.warn),
    busy: list.some((item) => item.busy),
  };
}

function statusNode(status: ScopeStatus): HTMLElement {
  return h(
    "span",
    { class: "project-status" },
    status.warn
      ? h("span", { class: "dot warn", title: "待处理" })
      : status.busy && h("span", { class: "spinner", title: "正在执行" }),
  );
}

function newProject(groupId?: string, mode?: NewProjectMode): void {
  openNewProject({
    groupId,
    mode,
    onCreated: (id) => {
      // 展开所在分组和它的上级，让新项目露出来。
      const parentId = listProjectGroups(currentTree()).find((item) => item.id === id)?.parentId;
      collapsedGroups.delete(id);
      if (parentId) collapsedGroups.delete(parentId);
      persistCollapsedGroups();
    },
  });
}

function addProjectMenu(anchor: HTMLElement): void {
  menu(anchor, [
    { label: "新建项目", action: () => newProject() },
    { label: "克隆 Git 项目", action: () => newProject(undefined, "clone") },
    { label: "新建分组", action: () => void createProjectGroup() },
  ]);
}

function folderMenu(event: MouseEvent, group: ProjectGroupNode, depth: number): void {
  event.preventDefault();
  event.stopPropagation();
  const tree = currentTree();
  const parentId = listProjectGroups(tree).find((item) => item.id === group.id)?.parentId;
  const items: MenuItem[] = [
    { label: "新建项目", action: () => newProject(group.id) },
    { label: "克隆 Git 项目", action: () => newProject(group.id, "clone") },
    { label: "新建子分组", action: () => void createProjectGroup(group.id), disabled: depth >= 2 },
    { label: "重命名", action: () => void renameProjectGroupById(group.id, group.name) },
  ];
  if (parentId) items.push({ label: "移到顶层", action: () => moveProjectFolder(group.id) });
  if (depth === 1 && !group.children.some((child) => child.type === "group")) {
    for (const item of listProjectGroups(tree).filter((entry) => entry.depth === 1 && entry.id !== group.id)) {
      items.push({ label: `移到 ${item.name}`, action: () => moveProjectFolder(group.id, item.id) });
    }
  }
  items.push({ label: "解散分组", action: () => dissolveProjectGroup(group.id, group.name) });
  menu(event.currentTarget as HTMLElement, items, false, items.length > 8, { x: event.clientX, y: event.clientY });
}

function navItem(name: IconName, label: string, active: boolean, onclick: () => void, badge = ""): HTMLElement {
  return h(
    "button",
    { type: "button", class: active ? "nav-item active" : "nav-item", onclick },
    icon(name),
    h("span", { textContent: label }),
    badge && h("em", { textContent: badge }),
  );
}

function loginRow(info: TerminalInfo): HTMLElement {
  const label = displaySessionTitle(info.sessionId, info.title) || `登录 ${info.account}`;
  return h(
    "div",
    {
      class: state.view === "login" && state.terminalId === info.id ? "row session active" : "row session",
      title: label,
      onclick: () => focusTerminal(info),
      oncontextmenu: (event: MouseEvent) => {
        event.preventDefault();
        menu(event.currentTarget as HTMLElement, [{ label: "结束登录", action: () => closeTerminal(info) }], false, false, {
          x: event.clientX,
          y: event.clientY,
        });
      },
    },
    h("span", { class: info.running ? "dot on" : "dot off" }),
    h("span", { class: "label", textContent: label }),
    h("span", { class: `tag ${toolClass(info.agent, info.cli)}`, textContent: toolTag(info.agent, info.cli), title: toolName(info.agent, info.cli) }),
  );
}

/** 和其他导航项同样式，右侧保留会话状态和悬停时的新建按钮。 */
function generalAgent(status: ScopeStatus): HTMLElement {
  const item = navItem("cage", GENERAL_AGENT_NAME, isActive(GENERAL_AGENT_DIR), () => openProject(GENERAL_AGENT_DIR));
  item.title = "处理 Cagemate 配置等不属于项目的事情";
  item.append(statusNode(status));
  return h("div", { class: "nav-general" }, item, lucideButton(Plus, "新建会话", (event) => newSessionMenu(event.currentTarget as HTMLElement, GENERAL_AGENT_DIR)));
}

function runButton(dir: string): HTMLButtonElement {
  const button = lucideButton(Play, "启动与部署", (event) => void openRunMenu(event.currentTarget as HTMLElement, dir));
  button.classList.add("run-action");
  return button;
}

function project(dir: string): HTMLElement {
  const label = projectDisplayName(currentTree(), dir);
  const head = h(
    "div",
    {
      class: isActive(dir) ? "row project active" : "row project",
      title: label === basename(dir) ? dir : `${label}\n${dir}`,
      onclick: () => openProject(dir),
    },
    lucide(Box),
    h("span", { class: "label", textContent: label }),
    statusNode(scopeStatus(dir)),
    h(
      "span",
      { class: "actions" },
      lucideButton(GitBranch, "Git", () => openGitDialog(dir)),
      runButton(dir),
      lucideButton(Pencil, "修改项目", () => editProject(dir)),
      lucideButton(Trash2, "移除项目", () => removeProject(dir)),
    ),
  );
  return h("div", { class: "project-group" }, head);
}

function folderGroup(group: ProjectGroupNode, depth: number): HTMLElement {
  const open = !collapsedGroups.has(group.id);
  const nested = open ? renderProjectTree(group.children, depth) : [];
  const paths = listProjectPaths(group.children);
  const head = h(
    "div",
    {
      class: !open && paths.some(isActive) ? "row folder active" : "row folder",
      title: group.name,
      onclick: () => {
        if (open) collapsedGroups.add(group.id);
        else collapsedGroups.delete(group.id);
        persistCollapsedGroups();
        changed();
      },
      oncontextmenu: (event: MouseEvent) => folderMenu(event, group, depth),
    },
    h("span", { class: open ? "tree-twist open" : "tree-twist" }, lucide(ChevronDown)),
    lucide(open ? FolderOpen : Folder),
    h("span", { class: "label", textContent: group.name }),
    !open && statusNode(mergeStatus(paths.map(scopeStatus))),
    h(
      "span",
      { class: "actions" },
      lucideButton(Plus, depth >= 2 ? "新建或克隆项目" : "新建项目或子分组", (event) => {
        menu(event.currentTarget as HTMLElement, [
          { label: "新建项目", action: () => newProject(group.id) },
          { label: "克隆 Git 项目", action: () => newProject(group.id, "clone") },
          ...(depth >= 2 ? [] : [{ label: "新建子分组", action: () => void createProjectGroup(group.id) }]),
        ]);
      }),
      lucideButton(Trash2, "解散分组", () => dissolveProjectGroup(group.id, group.name)),
    ),
  );
  return h("div", { class: `folder-block depth-${depth}` }, head, nested.length > 0 && h("div", { class: "folder-children" }, ...nested));
}

function renderProjectTree(nodes: ProjectTreeNode[], depth = 0): HTMLElement[] {
  return nodes.map((node) => (node.type === "project" ? project(node.path) : folderGroup(node, depth + 1)));
}

export function renderSidebar(): void {
  const { status } = state;
  const unlogged = status?.accounts.some((a) => a.loggedIn) === false;
  const general = scopeStatus(GENERAL_AGENT_DIR);
  keyed($("nav"), [state.view, unlogged, general, isActive(GENERAL_AGENT_DIR)], () => [
    navItem("globe", "浏览器", state.view === "browser", () => show("browser")),
    navItem("shield", "网络检查", state.view === "network", () => show("network")),
    navItem("chip", "虚拟机", state.view === "vm", () => show("vm")),
    navItem("user", "账号与设置", state.view === "settings", () => show("settings"), unlogged ? "未登录" : ""),
    generalAgent(general),
  ]);

  const logins = state.terminals.filter((t) => t.kind === "login");
  const workspaces = status?.config.workspaces ?? [];
  keyed(
    $("projects"),
    [
      workspaces,
      status?.config.projectTree,
      workspaces.map(scopeStatus),
      logins,
      state.view,
      state.view === "login" ? state.terminalId : "",
      currentProject(),
      [...collapsedGroups],
    ],
    () => [
      logins.length > 0 && h("div", { class: "section-label" }, "账号登录"),
      ...logins.map(loginRow),
      h("div", { class: "section-label projects-title" }, "项目", lucideButton(Plus, "新建项目或分组", (event) => addProjectMenu(event.currentTarget as HTMLElement))),
      h("div", { class: "project-tree" }, ...renderProjectTree(currentTree())),
      !workspaces.length && h("button", { type: "button", class: "show-more", textContent: "新建项目", onclick: () => newProject() }),
    ],
  );
}
