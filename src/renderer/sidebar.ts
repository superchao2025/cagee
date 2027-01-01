// 左侧栏：浏览器、网络检查、账号与设置入口，以及项目、进行中的会话和回收站。
import type { Status } from "../core/daemon";
import { AGENTS, type Agent } from "../core/gateway/agents";
import {
  groupIdOfProject,
  listProjectGroups,
  listProjectPaths,
  projectDisplayName,
  syncProjectTree,
  type ProjectGroupNode,
  type ProjectTreeNode,
} from "../core/projectGroups";
import { $, h, icon, iconButton, keyed, menu, toast, type IconName } from "./dom";
import { filesScope, openProjectFiles } from "./filesView";
import { openGitDialog } from "./gitDialog";
import { openRunMenu } from "./runMenu";
import {
  addProject,
  agentInstallLabel,
  agentInstalled,
  agentName,
  sessionKinds,
  agentTag,
  assignProjectGroup,
  createProjectGroup,
  dissolveProjectGroup,
  moveProjectFolder,
  projectGroupChoices,
  renameProjectAlias,
  renameProjectGroupById,
  toolClass,
  toolName,
  toolTag,
  displaySessionTitle,
  closeOpenSession,
  closeTerminal,
  openContinue,
  openSession,
  purgeSessions,
  resumeEndedSession,
  post,
  refresh,
  removeProject,
  show,
  state,
  changed,
} from "./store";
import type { LimitProposal } from "../core/daemon";
import type { SessionCli } from "../core/sessions";
import { openContinueDialog } from "./terminalView";

const collapsed = new Set<string>(JSON.parse(localStorage.getItem("collapsed") ?? "[]") as string[]);
const collapsedGroups = new Set<string>(JSON.parse(localStorage.getItem("collapsedGroups") ?? "[]") as string[]);
/** 当前显示了“内置 Agent”的项目。不持久化，重启后恢复为隐藏。 */
const builtinShown = new Set<string>();
/** 当前显示了回收站的项目。不持久化，重启后恢复为隐藏。 */
const trashShown = new Set<string>();

/** 打开分类时若项目已折叠则一并展开。 */
function expandProject(dir: string): void {
  if (!collapsed.has(dir)) return;
  collapsed.delete(dir);
  localStorage.setItem("collapsed", JSON.stringify([...collapsed]));
}

/** 切换项目下“内置 Agent”的显示；打开时若项目已折叠则一并展开。 */
function toggleBuiltin(dir: string): void {
  if (builtinShown.has(dir)) builtinShown.delete(dir);
  else {
    builtinShown.add(dir);
    expandProject(dir);
  }
  changed();
}

/** 切换项目下回收站的显示；打开时若项目已折叠则一并展开。 */
function toggleTrash(dir: string): void {
  if (trashShown.has(dir)) trashShown.delete(dir);
  else {
    trashShown.add(dir);
    expandProject(dir);
  }
  changed();
}

function currentTree(): ProjectTreeNode[] {
  const config = state.status?.config;
  return config ? syncProjectTree(config.projectTree, config.workspaces) : [];
}

function persistCollapsedGroups(): void {
  localStorage.setItem("collapsedGroups", JSON.stringify([...collapsedGroups]));
}

function addProjectMenu(anchor: HTMLElement): void {
  menu(anchor, [
    { label: "添加项目", action: () => void addProject() },
    { label: "新建分组", action: () => void createProjectGroup() },
  ]);
}

function moveProjectMenu(anchor: HTMLElement, path: string, at?: { x: number; y: number }): void {
  const current = groupIdOfProject(currentTree(), path);
  menu(
    anchor,
    projectGroupChoices().map((item) => ({
      label: item.label,
      checked: (item.id ?? "") === (current ?? ""),
      action: () => assignProjectGroup(path, item.id),
    })),
    false,
    projectGroupChoices().length > 8,
    at,
  );
}

function projectMenu(event: MouseEvent, dir: string): void {
  event.preventDefault();
  event.stopPropagation();
  const tree = currentTree();
  const grouped = !!groupIdOfProject(tree, dir);
  const builtinCount = builtinSessions(dir);
  const builtinVisible = builtinShown.has(dir);
  const trashCount = state.status ? trashSessions(state.status, dir).length : 0;
  const trashVisible = trashShown.has(dir);
  menu(
    event.currentTarget as HTMLElement,
    [
      { label: "打开文件", action: () => openProjectFiles(dir) },
      ...sessionCreateItems(dir),
      { label: "修改别名", action: () => void renameProjectAlias(dir) },
      { label: "移到分组", action: () => moveProjectMenu(event.currentTarget as HTMLElement, dir, { x: event.clientX, y: event.clientY }) },
      grouped && { label: "移出分组", action: () => assignProjectGroup(dir) },
      {
        label: builtinVisible ? "隐藏内置 Agent" : `内置 Agent（${builtinCount}）`,
        action: () => toggleBuiltin(dir),
        disabled: !builtinVisible && !builtinCount,
      },
      {
        label: trashVisible ? "隐藏回收站" : `回收站（${trashCount}）`,
        action: () => toggleTrash(dir),
        disabled: !trashVisible && !trashCount,
      },
      { label: "移除项目", action: () => removeProject(dir) },
    ].filter((item): item is { label: string; action: () => void; disabled?: boolean; title?: string } => !!item),
    false,
    false,
    { x: event.clientX, y: event.clientY },
  );
}

function folderMenu(event: MouseEvent, group: ProjectGroupNode, depth: number): void {
  event.preventDefault();
  event.stopPropagation();
  const tree = currentTree();
  const parentId = listProjectGroups(tree).find((item) => item.id === group.id)?.parentId;
  const items: { label: string; action: () => void; disabled?: boolean }[] = [
    { label: "添加项目到此分组", action: () => void addProject(group.id) },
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

export const inside = (cwd: string, project: string) => cwd === project || cwd.startsWith(`${project}/`);
export const basename = (dir: string) => dir.split("/").filter(Boolean).pop() ?? dir;

export function ago(time: number): string {
  const minutes = Math.floor((Date.now() - time) / 60_000);
  if (minutes < 1) return "刚刚";
  if (minutes < 60) return `${minutes} 分钟`;
  if (minutes < 24 * 60) return `${Math.floor(minutes / 60)} 小时`;
  return `${Math.floor(minutes / 1440)} 天`;
}

/** 会话归到路径最深的那个项目，避免嵌套项目互相清空回收站。 */
export function projectOf(cwd: string, workspaces: string[]): string | undefined {
  return workspaces.filter((dir) => inside(cwd, dir)).sort((a, b) => b.length - a.length)[0];
}

/** 只有用户删除后的会话才进回收站；重启不会把进行中的会话放进来。 */
export function trashSessions(status: Status, dir: string): Status["sessions"] {
  return status.sessions.filter((item) => item.open === false && projectOf(item.cwd, status.config.workspaces) === dir);
}

function liveSessionIds(): Set<string> {
  return new Set(state.terminals.filter((item) => item.kind === "session" && item.sessionId).map((item) => item.sessionId));
}

/** 进行中、但当前还没有终端的会话（例如刚重启、正在恢复）。 */
export function pendingSessions(status: Status, dir?: string): Status["sessions"] {
  const live = liveSessionIds();
  return status.sessions.filter((item) => item.open !== false && !live.has(item.id) && (!dir || inside(item.cwd, dir)));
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

function row(options: {
  label: string;
  title?: string;
  agent: Agent;
  cli?: SessionCli;
  dot?: string;
  meta?: string;
  active?: boolean;
  onclick: () => void;
  onmenu?: (event: MouseEvent) => void;
}): HTMLElement {
  return h(
    "div",
    {
      class: options.active ? "row session active" : "row session",
      title: options.title ?? options.label,
      onclick: options.onclick,
      oncontextmenu: options.onmenu
        ? (event) => {
            event.preventDefault();
            event.stopPropagation();
            options.onmenu!(event);
          }
        : undefined,
    },
    options.dot === "busy"
      ? h("span", { class: "spinner", title: "正在执行", ariaLabel: "正在执行" })
      : h("span", { class: `dot ${options.dot ?? ""}` }),
    h("span", { class: "label", textContent: options.label }),
    h("span", { class: `tag ${toolClass(options.agent, options.cli)}`, textContent: toolTag(options.agent, options.cli), title: toolName(options.agent, options.cli) }),
    options.meta && h("span", { class: "meta", textContent: options.meta }),
  );
}

function liveRow(info: TerminalInfo): HTMLElement {
  const fallback = info.mcpServer
    ? `授权 ${info.mcpServer}`
    : info.kind === "login"
      ? `登录 ${info.account}`
      : `新会话${info.account ? ` · ${info.account}` : ""}`;
  return row({
    label: displaySessionTitle(info.sessionId, info.title) || fallback,
    agent: info.agent,
    cli: info.cli,
    dot: info.limit || info.limitWait ? "warn" : info.busy ? "busy" : info.running ? "on" : "off",
    active: state.view === "terminal" && state.terminalId === info.id,
    onclick: () => resumeEndedSession(info),
    onmenu: (event) => {
      if (info.kind === "session" && info.sessionId) {
        sessionMenu(event, { id: info.sessionId, agent: info.agent, cli: info.cli, cwd: info.cwd }, info, () => closeTerminal(info));
        return;
      }
      menu(
        event.currentTarget as HTMLElement,
        [{ label: info.mcpServer ? "结束授权" : info.kind === "login" ? "结束登录" : "删除会话", action: () => closeTerminal(info) }],
        false,
        false,
        { x: event.clientX, y: event.clientY },
      );
    },
  });
}

export function sessionMenu(
  event: MouseEvent,
  session: { id: string; agent: Agent; cli?: SessionCli; cwd: string },
  live?: TerminalInfo,
  ondelete?: () => void,
  deleteLabel = "删除会话",
): void {
  const items: { label: string; action: () => void; disabled?: boolean; title?: string }[] = [];
  if (!live || !live.running) {
    const ready = agentInstalled(session.agent);
    items.push({
      label: ready ? "续接" : `续接（${agentInstallLabel(session.agent) || "未安装"}）`,
      action: () => (live ? resumeEndedSession(live) : openSession(session.agent, session.cwd, session.id, undefined, session.cli)),
      disabled: !ready,
    });
  }
  for (const agent of AGENTS.filter((item) => item !== session.agent && agentInstalled(item))) {
    items.push({
      label: `用 ${agentName[agent]} 继续`,
      action: () => void continueWith(agent, session, live),
    });
  }
  if (ondelete) items.push({ label: deleteLabel, action: ondelete });
  menu(event.currentTarget as HTMLElement, items, false, false, { x: event.clientX, y: event.clientY });
}

/** 弹出与额度耗尽相同的确认框；确认后停止原会话再接手。 */
async function continueWith(
  other: Agent,
  session: { id: string; cwd: string; agent?: Agent },
  live?: TerminalInfo,
): Promise<void> {
  let proposal: LimitProposal;
  try {
    proposal = await post<LimitProposal>("/sessions/continue-proposal", { sessionId: session.id, agent: other });
  } catch (err) {
    toast((err as Error).message);
    return;
  }
  const record = state.status?.sessions.find((item) => item.id === session.id);
  openContinueDialog(proposal, { id: session.id, cwd: session.cwd, title: live?.title || record?.title }, (choice) => {
    void finishContinue(choice, session, live);
  });
}

async function finishContinue(
  choice: { agent: Agent; accountId: string; target: string; carry: boolean },
  session: { id: string; cwd: string },
  live?: TerminalInfo,
): Promise<void> {
  const record = state.status?.sessions.find((item) => item.id === session.id);
  const history = record?.open === false;
  if (live) {
    window.cage.terminals.stop(live.id);
    if (state.terminalId === live.id) show("home", { terminalId: "", split: false });
    if (live.running) {
      const before = record?.updatedAt ?? 0;
      const deadline = Date.now() + 8_000;
      while (Date.now() < deadline) {
        await refresh();
        const current = state.status?.sessions.find((item) => item.id === session.id);
        if (!current) {
          toast("这个会话没有可交接的记录");
          return;
        }
        if (current.updatedAt > before) break;
        await new Promise((resolve) => setTimeout(resolve, 200));
      }
    }
  } else if (!history) {
    try {
      await post("/sessions/stop", { id: session.id });
    } catch (err) {
      toast((err as Error).message);
      return;
    }
  }
  openContinue(choice, session.cwd, session.id);
}

function sessionCreateItems(cwd: string): { label: string; action: () => void; disabled?: boolean; title?: string }[] {
  return sessionKinds()
    .filter(({ agent }) => agentInstalled(agent))
    .map(({ agent, cli }) => {
      const name = toolName(agent, cli);
      return {
        label: `新建 ${name} 会话`,
        action: () => openSession(agent, cwd, undefined, undefined, cli),
      };
    });
}

function newSessionMenu(anchor: HTMLElement, cwd: string): void {
  const items = sessionCreateItems(cwd);
  if (items.length) {
    menu(anchor, items);
    return;
  }
  menu(anchor, [
    sessionKinds().length
      ? { label: "没有已安装的工具", action: () => show("network"), disabled: true }
      : { label: "请先添加账号", action: () => show("settings", { settingsTab: "claude" }), disabled: true },
  ]);
}

function pendingRow(session: Status["sessions"][number]): HTMLElement {
  return row({
    label: session.title || `${toolName(session.agent, session.cli)} 会话`,
    title: session.title || session.cwd,
    agent: session.agent,
    cli: session.cli,
    dot: "off",
    onclick: () => openSession(session.agent, session.cwd, session.id, undefined, session.cli),
    onmenu: (event) => sessionMenu(event, session, undefined, () => closeOpenSession(session)),
  });
}

/** 快捷按钮开的会话归到“内置 Agent”。重启恢复的终端没带 action，从会话记录里取。 */
function isBuiltin(info: TerminalInfo): boolean {
  return !!(info.action ?? state.status?.sessions.find((item) => item.id === info.sessionId)?.action);
}

/** 项目下快捷按钮开出的会话数量。 */
function builtinSessions(dir: string): number {
  const live = state.terminals.filter((t) => t.kind === "session" && inside(t.cwd, dir) && isBuiltin(t)).length;
  const pending = state.status ? pendingSessions(state.status, dir).filter((s) => s.action).length : 0;
  return live + pending;
}

/** “内置 Agent”默认隐藏。从项目右键菜单打开后列出快捷会话；全部结束后自动隐藏。 */
function builtinGroup(dir: string, live: TerminalInfo[], pending: Status["sessions"]): HTMLElement[] {
  if (!builtinShown.has(dir)) return [];
  const count = live.length + pending.length;
  if (!count) {
    builtinShown.delete(dir);
    return [];
  }
  const head = h(
    "div",
    {
      class: "row builtin",
      title: "快捷按钮开的会话",
      onclick: () => toggleBuiltin(dir),
    },
    h("span", { class: "tree-twist open" }, icon("chevron")),
    h("span", { class: "label", textContent: "内置 Agent" }),
    h("span", { class: "meta", textContent: String(count) }),
  );
  return [head, h("div", { class: "builtin-list" }, ...live.map(liveRow), ...pending.map(pendingRow))];
}

function trashRow(session: Status["sessions"][number]): HTMLElement {
  const node = row({
    label: session.title || `${toolName(session.agent, session.cli)} 会话`,
    title: session.title || session.cwd,
    agent: session.agent,
    cli: session.cli,
    dot: "off",
    meta: ago(session.updatedAt),
    onclick: () => undefined,
    onmenu: (event) =>
      sessionMenu(event, session, undefined, () => void purgeSessions([session.id], "彻底删除这个会话？虚拟机里的对话也会删除，无法恢复。"), "彻底删除"),
  });
  node.classList.add("trash-item");
  node.append(
    h(
      "span",
      { class: "actions" },
      iconButton("trash", "彻底删除", () => void purgeSessions([session.id], "彻底删除这个会话？虚拟机里的对话也会删除，无法恢复。")),
    ),
  );
  return node;
}

/** 回收站默认隐藏。从项目右键菜单打开后列出已删除会话；清空或删光后自动隐藏。 */
function trashGroup(dir: string): HTMLElement[] {
  if (!trashShown.has(dir)) return [];
  const sessions = state.status ? trashSessions(state.status, dir) : [];
  if (!sessions.length) {
    trashShown.delete(dir);
    return [];
  }
  const head = h(
    "div",
    {
      class: "row trash",
      title: "已删除的会话",
      onclick: () => toggleTrash(dir),
    },
    h("span", { class: "tree-twist open" }, icon("chevron")),
    icon("trash"),
    h("span", { class: "label", textContent: "回收站" }),
    h("span", { class: "meta", textContent: String(sessions.length) }),
    h(
      "span",
      { class: "actions" },
      iconButton(
        "trash",
        "清空回收站",
        () => void purgeSessions(
          sessions.map((item) => item.id),
          "清空回收站？其中的会话和虚拟机里的对话都会删除，无法恢复。",
        ),
      ),
    ),
  );
  return [head, h("div", { class: "trash-list" }, ...sessions.map(trashRow))];
}

function project(dir: string, depth = 0): HTMLElement {
  const open = !collapsed.has(dir);
  const live = state.terminals.filter((t) => t.kind === "session" && inside(t.cwd, dir));
  const pending = state.status ? pendingSessions(state.status, dir) : [];
  const rows = [...live.filter((t) => !isBuiltin(t)).map(liveRow), ...pending.filter((s) => !s.action).map(pendingRow)];
  const builtinLive = live.filter(isBuiltin);
  const builtinPending = pending.filter((s) => s.action);
  const builtin = builtinGroup(dir, builtinLive, builtinPending);
  const trash = trashGroup(dir);
  const label = projectDisplayName(currentTree(), dir);

  const head = h(
    "div",
    {
      class: filesScope() === dir ? "row project active" : "row project",
      title: label === basename(dir) ? dir : `${label}\n${dir}`,
      onclick: () => openProjectFiles(dir),
      oncontextmenu: (event: MouseEvent) => projectMenu(event, dir),
    },
    h(
      "span",
      {
        class: open ? "tree-twist open" : "tree-twist",
        onclick: (event: MouseEvent) => {
          event.stopPropagation();
          if (open) collapsed.add(dir);
          else collapsed.delete(dir);
          localStorage.setItem("collapsed", JSON.stringify([...collapsed]));
          changed();
        },
      },
      icon("chevron"),
    ),
    icon("folder"),
    h("span", { class: "label", textContent: label }),
    h(
      "span",
      { class: "actions" },
      iconButton("branch", "Git", () => openGitDialog(dir)),
      iconButton("play", "启动与部署", (event) => void openRunMenu(event.currentTarget as HTMLElement, dir)),
      iconButton("plus", "新建会话", (event) => newSessionMenu(event.currentTarget as HTMLElement, dir)),
      iconButton("trash", "移除项目", () => removeProject(dir)),
    ),
  );

  return h(
    "div",
    { class: depth ? `project-group depth-${depth}` : "project-group" },
    head,
    ...(open
      ? [...rows, !rows.length && !builtinLive.length && !builtinPending.length && h("div", { class: "empty", textContent: "暂无会话" }), ...builtin, ...trash].filter(
          (node): node is HTMLElement => !!node,
        )
      : []),
  );
}

function groupContainsActive(group: ProjectGroupNode): boolean {
  const scope = filesScope();
  if (scope && listProjectPaths(group.children).includes(scope)) return true;
  if (state.view !== "terminal" || !state.terminalId) return false;
  const live = state.terminals.find((item) => item.id === state.terminalId);
  return !!live && listProjectPaths(group.children).some((dir) => inside(live.cwd, dir));
}

function folderGroup(group: ProjectGroupNode, depth: number): HTMLElement {
  const open = !collapsedGroups.has(group.id);
  const nested = group.children.flatMap((node) => (node.type === "project" ? [project(node.path, depth)] : [folderGroup(node, depth + 1)]));
  const live = state.terminals.filter((item) => item.kind === "session" && listProjectPaths(group.children).some((dir) => inside(item.cwd, dir)));
  const warn = live.some((item) => item.limit || item.limitWait);
  const busy = live.some((item) => item.busy);
  const head = h(
    "div",
    {
      class: !open && groupContainsActive(group) ? "row folder active" : "row folder",
      title: group.name,
      onclick: () => {
        if (open) collapsedGroups.add(group.id);
        else collapsedGroups.delete(group.id);
        persistCollapsedGroups();
        changed();
      },
      oncontextmenu: (event: MouseEvent) => folderMenu(event, group, depth),
    },
    h("span", { class: open ? "tree-twist open" : "tree-twist" }, icon("chevron")),
    icon("folder"),
    h("span", { class: "label", textContent: group.name }),
    !open && warn ? h("span", { class: "dot warn" }) : !open && busy && h("span", { class: "spinner", title: "正在执行" }),
    h("span", { class: "meta", textContent: String(listProjectPaths(group.children).length) }),
    h(
      "span",
      { class: "actions" },
      iconButton("plus", depth >= 2 ? "添加项目到此分组" : "添加项目或子分组", (event) => {
        const anchor = event.currentTarget as HTMLElement;
        if (depth >= 2) {
          void addProject(group.id);
          return;
        }
        menu(anchor, [
          { label: "添加项目到此分组", action: () => void addProject(group.id) },
          { label: "新建子分组", action: () => void createProjectGroup(group.id) },
        ]);
      }),
      iconButton("trash", "解散分组", () => dissolveProjectGroup(group.id, group.name)),
    ),
  );
  return h("div", { class: `folder-block depth-${depth}` }, head, ...(open ? nested : []));
}

function renderProjectTree(nodes: ProjectTreeNode[], depth = 0): HTMLElement[] {
  return nodes.map((node) => (node.type === "project" ? project(node.path, depth) : folderGroup(node, depth + 1)));
}

export function renderSidebar(): void {
  const { status } = state;
  const unlogged = status?.accounts.some((a) => a.loggedIn) === false;
  keyed($("nav"), [state.view, unlogged, filesScope()], () => [
    navItem("globe", "浏览器", state.view === "browser", () => show("browser")),
    navItem("shield", "网络检查", state.view === "network", () => show("network")),
    navItem("chip", "虚拟机", state.view === "vm", () => show("vm")),
    navItem("user", "账号与设置", state.view === "settings", () => show("settings"), unlogged ? "未登录" : ""),
  ]);

  const logins = state.terminals.filter((t) => t.kind === "login");
  keyed(
    $("projects"),
    [status?.config.workspaces, status?.config.projectTree, status?.sessions, state.terminals, state.view, state.terminalId, [...collapsed], [...collapsedGroups], [...builtinShown], [...trashShown], filesScope()],
    () => [
      logins.length > 0 && h("div", { class: "section-label" }, "账号登录"),
      ...logins.map(liveRow),
      h("div", { class: "section-label" }, "项目", iconButton("plus", "添加项目或分组", (event) => addProjectMenu(event.currentTarget as HTMLElement))),
      ...renderProjectTree(status ? syncProjectTree(status.config.projectTree, status.config.workspaces) : []),
      !status?.config.workspaces.length &&
        h("button", { type: "button", class: "show-more", textContent: "添加项目目录", onclick: () => void addProject() }),
    ],
  );

}
