// 界面状态与操作：侧栏和各页面都经由这里读写。
import { CONFIG_CONFLICT, CONFIG_RETRIES } from "../core/configRevision";
import type { LimitChoice, Status } from "../core/daemon";
import { AGENTS, type Agent } from "../core/gateway/agents";
import {
  addProjectGroup,
  insertProject,
  listProjectGroups,
  moveGroupToParent,
  moveProjectToGroup,
  PROJECT_ALIAS_MAX,
  PROJECT_GROUP_NAME_MAX,
  projectAliasOf,
  removeProjectGroup,
  renameProjectGroup,
  setProjectAlias,
  syncProjectTree,
  type ProjectTreeNode,
} from "../core/projectGroups";
import { ACTION_TITLE, followUpInput, isDeployAction, LOW_MODEL, quickTaskOf, resolveQuickAgent, type DeployAction, type QuickAction } from "../core/quickActions";
import type { SessionCli } from "../core/sessions";
import type { TerminalInfo } from "../main/terminals";
import { askConfirm, askText, toast } from "./dom";

export type View = "home" | "terminal" | "browser" | "files" | "network" | "vm" | "settings";
export type SettingsTab = "claude" | "cursor" | "codex" | "network" | "session" | "quick" | "mcp" | "projects" | "dependencies" | "devices" | "vm";

export const state = {
  status: undefined as Status | undefined,
  terminals: [] as TerminalInfo[],
  view: "home" as View,
  terminalId: "",
  split: false,
  settingsTab: "claude" as SettingsTab,
  rate: { up: 0, down: 0 },
  /** 最近一段时间的网速采样，约 1.5 秒一个。在这里积累，切到虚拟机页就能看到之前的曲线。 */
  rateHistory: [] as { up: number; down: number }[],
};

const RATE_SAMPLES = 60;

export const agentName: Record<Agent, string> = { claude: "Claude Code", cursor: "Cursor", codex: "Codex" };
export const agentTag: Record<Agent, string> = { claude: "CC", cursor: "CS", codex: "CX" };

export function toolName(agent: Agent, cli?: SessionCli): string {
  return cli === "grok" ? "Grok" : agentName[agent];
}

export function toolTag(agent: Agent, cli?: SessionCli): string {
  return cli === "grok" ? "GK" : agentTag[agent];
}

export function toolClass(agent: Agent, cli?: SessionCli): string {
  return cli === "grok" ? "grok" : agent;
}

export const phaseName: Record<Status["phase"], string> = {
  stopped: "环境未启动",
  starting: "环境启动中",
  installing: "正在安装组件",
  checking: "网络检查中",
  ready: "环境运行正常",
  blocked: "网络已阻断",
  paused: "网络已暂停",
};

const listeners: (() => void)[] = [];
export const onChange = (listener: () => void) => listeners.push(listener);
export const changed = () => listeners.forEach((listener) => listener());

export function show(view: View, patch: Partial<typeof state> = {}): void {
  Object.assign(state, { view }, patch);
  changed();
}

export const isOpen = () => state.status?.gate.mode === "open";

/** 用户改过的名称优先；否则用终端实时标题，再退回已保存标题。 */
export function displaySessionTitle(sessionId?: string, liveTitle?: string): string {
  const record = state.status?.sessions.find((item) => item.id === sessionId);
  if (record?.titleLocked && record.title) return record.title;
  return liveTitle || record?.title || "";
}

export function agentHasAccount(agent: Agent): boolean {
  return !!state.status?.accounts.some((item) => item.agent === agent);
}

export function sessionKinds(): { agent: Agent; cli?: SessionCli }[] {
  const kinds: { agent: Agent; cli?: SessionCli }[] = [
    { agent: "claude" },
    { agent: "cursor", cli: "cursor" },
    { agent: "cursor", cli: "grok" },
    { agent: "codex" },
  ];
  return kinds.filter((item) => agentHasAccount(item.agent));
}

export function agentInstalled(agent: Agent): boolean {
  const info = state.status?.vm.install?.[agent];
  if (info) return info.state === "installed";
  return state.status?.vm.installed?.[agent] !== false;
}

export function agentInstallLabel(agent: Agent): string {
  const info = state.status?.vm.install?.[agent];
  if (!info || info.state === "installed") return "";
  if (info.state === "installing") {
    return info.progress == null ? "安装中" : `安装中 ${Math.round(info.progress)}%`;
  }
  if (info.state === "failed") return "安装失败";
  if (info.state === "skipped") return "暂不安装";
  return "未安装";
}

let traffic: { up: number; down: number; at: number } | undefined;
let requested = 0;
let applied = 0;

export async function refresh(): Promise<void> {
  const order = ++requested;
  const status = await window.cage.api<Status>("GET", "/status").catch(() => undefined);
  // 更晚发出的请求已经返回过，旧结果不能盖掉它。
  if (order < applied) return;
  applied = order;
  state.status = status;
  if (!state.status) {
    changed();
    return;
  }
  const now = Date.now();
  const { up, down } = state.status.traffic;
  if (traffic && now - traffic.at >= 500) {
    const seconds = (now - traffic.at) / 1000;
    state.rate = { up: Math.max(0, up - traffic.up) / seconds, down: Math.max(0, down - traffic.down) / seconds };
    state.rateHistory = [...state.rateHistory, state.rate].slice(-RATE_SAMPLES);
  }
  if (!traffic || now - traffic.at >= 500) traffic = { up, down, at: now };
  changed();
}

/** 执行操作，失败时弹提示，结束后刷新。 */
export async function act(action: () => unknown): Promise<void> {
  try {
    await action();
  } catch (err) {
    toast((err as Error).message);
  }
  await refresh();
}

export const post = <T = unknown>(route: string, body?: unknown) => window.cage.api<T>("POST", route, body);
export const putConfig = (patch: unknown) => window.cage.api("PUT", "/config", patch);

/** 列表类配置要在最新值上改写；别处抢先改过时重新读取再改。 */
export async function editConfig(build: (config: Status["config"]) => Partial<Status["config"]>): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    const status = await window.cage.api<Status>("GET", "/status");
    try {
      await putConfig({ ...build(status.config), baseRevision: status.configRevision });
      return;
    } catch (err) {
      if (attempt >= CONFIG_RETRIES || !(err as Error).message.includes(CONFIG_CONFLICT)) throw err;
    }
  }
}

/** 耗时操作不等待返回，进度靠轮询显示。 */
export function start(route: string): void {
  void post(route).catch((err: Error) => toast(err.message));
  setTimeout(() => void refresh(), 300);
}

function requireOpen(agent: Agent): boolean {
  if (!isOpen()) {
    toast("网络尚未放行，请先启动环境并等待检查通过");
    show("network");
    return false;
  }
  if (state.status?.blocked?.[agent]) {
    toast(`${agentName[agent]} 当前受限：${state.status.blocked[agent] || state.status.targets?.[agent]?.detail || "目标域名尚未检查"}`);
    show("network");
    return false;
  }
  if (!agentInstalled(agent)) {
    toast(`${agentName[agent]} 尚未安装完成，请等待该工具安装结束`);
    show("network");
    return false;
  }
  return true;
}

async function openTerminal(request: Omit<TerminalRequest, "cols" | "rows">): Promise<void> {
  try {
    const id = await window.cage.terminals.open({ ...request, cols: 120, rows: 32 });
    // MCP 授权要同时看到终端和虚拟机浏览器。
    show("terminal", { terminalId: id, split: !!request.mcpServer });
  } catch (err) {
    toast((err as Error).message);
  }
}

/** 已结束但仍留在列表里的会话：重新接入原终端，保留之前的输出。 */
export function resumeEndedSession(info: TerminalInfo): void {
  if (info.kind !== "session" || !info.sessionId || info.running) {
    show("terminal", { terminalId: info.id, split: !!info.mcpServer });
    return;
  }
  if (!requireOpen(info.agent)) return;
  if (info.cli === "grok") {
    if (!state.status?.accounts.some((a) => a.agent === "cursor")) {
      toast("还没有 Cursor 账号，请先添加账号后再启动 Grok");
      show("settings", { settingsTab: "cursor" });
      return;
    }
  } else if (!state.status?.accounts.some((a) => a.agent === info.agent && a.loggedIn)) {
    toast(`还没有已登录的 ${agentName[info.agent]} 账号，请先添加并登录`);
    show("settings", { settingsTab: info.agent });
    return;
  }
  show("terminal", { terminalId: info.id, split: false });
  // 先切过去让用户看到之前的输出，确认后才重新启动 CLI。
  const title = displaySessionTitle(info.sessionId, info.title);
  void askConfirm("续接会话", [...(title ? [`会话：${title}`] : []), `项目：${info.cwd}`, `会启动 ${toolName(info.agent, info.cli)} 续接这个会话。`], "续接")
    .then(async (ok) => {
      if (ok && !(await window.cage.terminals.reconnect(info.id))) toast("这个会话当前不能续接");
    })
    .catch((err: Error) => toast(err.message));
}

export function openSession(agent: Agent, cwd: string, resume?: string, from?: string, cli?: SessionCli): void {
  if (!requireOpen(agent)) return;
  const record = resume ? state.status?.sessions.find((item) => item.id === resume) : undefined;
  const launch = cli ?? record?.cli;
  if (launch === "grok") {
    if (!state.status?.accounts.some((a) => a.agent === "cursor")) {
      toast("还没有 Cursor 账号，请先添加账号后再启动 Grok");
      show("settings", { settingsTab: "cursor" });
      return;
    }
  } else if (!state.status?.accounts.some((a) => a.agent === agent && a.loggedIn)) {
    toast(`还没有已登录的 ${agentName[agent]} 账号，请先添加并登录`);
    show("settings", { settingsTab: agent });
    return;
  }
  const open = () => void openTerminal({ kind: "session", agent, cli: launch, cwd, resume, from });
  // 新建会话要先在下拉菜单里选工具，不再另外确认；续接是单击即启动。
  if (!resume) return open();
  const lines = [...(record?.title ? [`会话：${record.title}`] : []), `项目：${cwd}`, `会启动 ${toolName(agent, launch)} 续接这个会话。`];
  void askConfirm("续接会话", lines, "续接").then((ok) => {
    if (ok) open();
  });
}

const launching = new Set<string>();
/** 上次把指令发给某个快捷会话的时间；CLI 启动中还不显示忙碌，短时间内不重复发。 */
const actionSentAt = new Map<string, number>();
const RESEND_AFTER_MS = 20_000;

const ACTION_CONFIRM: Record<Exclude<QuickAction, DeployAction>, string> = {
  commit: "会提交项目里的改动，提交后再问你是否推送。",
  start: "会在后台启动项目的服务。",
};

const hasLogin = (agent: Agent): boolean => !!state.status?.accounts.some((item) => item.agent === agent && item.loggedIn);

/** 快捷任务能直接用的工具：已登录、已安装、目标域名没有被拦。 */
const quickUsable = (agent: Agent): boolean => hasLogin(agent) && agentInstalled(agent) && !state.status?.blocked?.[agent];

/** 提交和启动单击即执行，先确认；部署要先在下拉菜单里选目标，不再确认。 */
function confirmAction(action: QuickAction, cwd: string, agent: Agent, again: boolean): Promise<boolean> {
  const setting = state.status!.config.quickTasks[quickTaskOf(action)];
  if (isDeployAction(action)) {
    if (setting.agent !== agent) toast(`配置的 ${agentName[setting.agent]} 在这台机器上不可用，改用 ${agentName[agent]} 部署`);
    return Promise.resolve(true);
  }
  const model = setting.agent === agent ? setting.model : LOW_MODEL[agent];
  const tool = `${agentName[agent]}${model ? `（${model}）` : ""}`;
  return askConfirm(
    ACTION_TITLE[action],
    [
      `项目：${cwd}`,
      `${again ? "再次执行：" : ""}${ACTION_CONFIRM[action]}`,
      ...(setting.agent === agent ? [] : [`配置的 ${agentName[setting.agent]} 在这台机器上不可用，改用下面的工具。`]),
      `由 ${tool} 执行，过程中的命令免确认。`,
    ],
    "开始",
  );
}

const actionOf = (info: TerminalInfo): QuickAction | undefined =>
  info.action ?? state.status?.sessions.find((item) => item.id === info.sessionId)?.action;

/**
 * 把部署续接到这个项目已结束的部署会话里；没有可续接的返回 false。
 * 列表里已结束的旧终端先移掉，避免同一个会话出现两行。
 */
async function resumeDeploy(action: QuickAction, cwd: string, agent: Agent, key: string): Promise<boolean> {
  const record = state.status?.sessions
    .filter((item) => item.open !== false && item.cwd === cwd && item.agent === agent && isDeployAction(item.action))
    .sort((a, b) => b.updatedAt - a.updatedAt)[0];
  if (!record) return false;
  for (const info of state.terminals.filter((item) => item.kind === "session" && item.sessionId === record.id)) {
    window.cage.terminals.release(info.id);
  }
  actionSentAt.set(key, Date.now());
  await openTerminal({ kind: "session", agent, cli: record.cli, cwd, resume: record.id, action });
  return true;
}

/**
 * 项目快捷按钮：已有运行中的同类会话就切过去，空闲的再发一次指令；否则新开一个。
 * 各部署目标算同一类，一个项目的部署都在一个会话里，部署中不能再发起。
 */
export async function runAction(action: QuickAction, cwd: string): Promise<void> {
  if (isDeployAction(action) && state.status && !state.status.config.hostBridge.hostBuild) {
    toast("部署需要先开启“在 Mac 上编译和安装”");
    show("settings", { settingsTab: "devices" });
    return;
  }
  if (!state.status) {
    toast("守护进程未连接");
    return;
  }
  const task = quickTaskOf(action);
  const key = `${task}\n${cwd}`;
  const configured = state.status.config.quickTasks[task].agent;
  const agent = resolveQuickAgent(configured, quickUsable);
  const active = state.terminals.filter((t) => {
    const other = actionOf(t);
    return t.kind === "session" && t.running && t.cwd === cwd && !!other && quickTaskOf(other) === task;
  });
  const working = active.find((t) => t.busy || t.limit || t.limitWait);
  // 设置里换过工具后，空闲的旧会话不再复用。
  const running = working ?? active.find((t) => t.agent === agent);
  if (running) {
    show("terminal", { terminalId: running.id, split: false });
    if (working || Date.now() - (actionSentAt.get(key) ?? 0) < RESEND_AFTER_MS) {
      toast(task === "deploy" ? "正在部署，完成后才能重新部署" : `“${ACTION_TITLE[action]}”的会话还在进行中，已切换过去`);
      return;
    }
    if (!(await confirmAction(action, cwd, running.agent, true))) return;
    actionSentAt.set(key, Date.now());
    window.cage.terminals.input(running.id, followUpInput(action, state.status.config.hostBridge.hostBuild));
    // 文本和回车分开发送，避免被当成粘贴。
    await new Promise((resolve) => setTimeout(resolve, 200));
    window.cage.terminals.input(running.id, "\r");
    return;
  }
  if (launching.has(key)) return;
  if (!agent) {
    // 有登录过的工具时，说明它具体卡在哪一步。
    const loggedIn = AGENTS.find(hasLogin);
    if (loggedIn) requireOpen(loggedIn);
    else {
      toast("快捷任务需要至少一个已登录的工具账号，请先添加并登录");
      show("settings", { settingsTab: AGENTS.find(agentInstalled) ?? configured });
    }
    return;
  }
  if (!requireOpen(agent)) return;
  if (!(await confirmAction(action, cwd, agent, false))) return;
  // 确认框被别的对话框顶掉时不会返回结果，所以到这里才占位。
  if (launching.has(key)) return;
  launching.add(key);
  try {
    if (task === "deploy" && (await resumeDeploy(action, cwd, agent, key))) return;
    actionSentAt.set(key, Date.now());
    await openTerminal({ kind: "session", agent, cli: agent === "cursor" ? "cursor" : undefined, cwd, action });
  } finally {
    launching.delete(key);
  }
}

export function openContinue(choice: LimitChoice, cwd: string, sessionId: string): void {
  if (!requireOpen(choice.agent)) return;
  if (!state.status?.accounts.some((a) => a.agent === choice.agent && a.loggedIn)) {
    toast(`还没有已登录的 ${agentName[choice.agent]} 账号，请先添加并登录`);
    show("settings", { settingsTab: choice.agent });
    return;
  }
  void openTerminal({
    kind: "session",
    agent: choice.agent,
    cwd,
    continue: { sessionId, ...choice },
  });
}

export function openLogin(agent: Agent, account: string, cli?: SessionCli): void {
  if (!requireOpen(agent)) return;
  const running = state.terminals.find(
    (t) => t.kind === "login" && !t.mcpServer && t.agent === agent && t.cli === cli && t.account === account && t.running,
  );
  if (running) show("terminal", { terminalId: running.id, split: false });
  else void openTerminal({ kind: "login", agent, cli, account });
}

/** 在某个工具里给 OAuth 类型的 MCP 服务授权。 */
export function openMcpLogin(agent: Agent, mcpServer: string): void {
  if (!requireOpen(agent)) return;
  if (!hasLogin(agent)) {
    toast(`请先登录一个 ${agentName[agent]} 账号`);
    show("settings", { settingsTab: agent });
    return;
  }
  const same = state.terminals.filter((t) => t.kind === "login" && t.agent === agent && t.mcpServer === mcpServer);
  const running = same.find((t) => t.running);
  if (running) {
    show("terminal", { terminalId: running.id, split: true });
    return;
  }
  // 上次失败留下的终端先清掉。
  for (const info of same) window.cage.terminals.close(info.id);
  void openTerminal({ kind: "login", agent, mcpServer });
}

export function closeTerminal(info: TerminalInfo): void {
  // 已结束的会话删除同样要确认；只有已结束的登录记录直接移除。
  if ((info.running || info.kind === "session") && !confirm(info.mcpServer ? "结束授权流程？" : info.kind === "login" ? "结束登录流程？" : "删除这个会话？之后可以从项目回收站续接。")) return;
  window.cage.terminals.close(info.id);
  if (state.terminalId === info.id) show("home", { terminalId: "", split: false });
}

export function closeOpenSession(session: { id: string; agent: Agent; cwd: string }): void {
  const live = state.terminals.find((item) => item.kind === "session" && item.sessionId === session.id);
  if (live) {
    closeTerminal(live);
    return;
  }
  if (!confirm("删除这个会话？之后可以从项目回收站续接。")) return;
  window.cage.terminals.closeSession(session.id);
  void refresh();
}

/** 彻底删除回收站里的会话，连虚拟机内的对话一起去掉。 */
export async function purgeSessions(ids: string[], confirmText: string): Promise<void> {
  if (!ids.length) return;
  if (!confirm(confirmText)) return;
  await act(async () => {
    const result = await post<{ purged: string[]; warnings: string[] }>("/sessions/purge", { ids });
    if (result.warnings.length) toast(result.warnings[0]!);
  });
}

const treeOf = (config: Status["config"]): ProjectTreeNode[] => syncProjectTree(config.projectTree, config.workspaces);

function currentProjectTree(): ProjectTreeNode[] {
  return treeOf(state.status!.config);
}

/** 按最新配置改写项目分组；改写抛出的错误同样弹提示。 */
async function saveProjectTree(change: (tree: ProjectTreeNode[]) => ProjectTreeNode[]): Promise<void> {
  await act(() => editConfig((config) => ({ workspaces: config.workspaces, projectTree: change(treeOf(config)) })));
}

export async function addProject(groupId?: string): Promise<void> {
  const dir = await window.cage.pickDirectory();
  if (!dir || !state.status) return;
  await act(() =>
    editConfig((config) => ({ workspaces: [...config.workspaces, dir], projectTree: insertProject(treeOf(config), dir, groupId) })),
  );
}

export async function createProjectGroup(parentId?: string): Promise<void> {
  if (!state.status) return;
  const name = await askText(parentId ? "新建子分组" : "新建分组", "分组名称", "", PROJECT_GROUP_NAME_MAX);
  if (!name) return;
  await saveProjectTree((tree) => addProjectGroup(tree, name, parentId));
}

export async function renameProjectGroupById(id: string, current: string): Promise<void> {
  if (!state.status) return;
  const name = await askText("重命名分组", "分组名称", current, PROJECT_GROUP_NAME_MAX);
  if (!name || name === current) return;
  await saveProjectTree((tree) => renameProjectGroup(tree, id, name));
}

export async function renameProjectAlias(path: string): Promise<void> {
  if (!state.status) return;
  const current = projectAliasOf(currentProjectTree(), path);
  const name = await askText("修改项目别名", "留空则使用目录名", current, PROJECT_ALIAS_MAX, true);
  if (name === undefined || name === current) return;
  await saveProjectTree((tree) => setProjectAlias(tree, path, name));
}

export function dissolveProjectGroup(id: string, name: string): void {
  if (!state.status || !confirm(`解散分组「${name}」？里面的项目和子分组会回到上一层，不会删除任何文件。`)) return;
  void saveProjectTree((tree) => removeProjectGroup(tree, id));
}

export function assignProjectGroup(path: string, groupId?: string): void {
  if (!state.status) return;
  void saveProjectTree((tree) => moveProjectToGroup(tree, path, groupId));
}

export function moveProjectFolder(id: string, parentId?: string): void {
  if (!state.status) return;
  void saveProjectTree((tree) => moveGroupToParent(tree, id, parentId));
}

export function projectGroupChoices(): { id?: string; label: string }[] {
  if (!state.status) return [{ label: "未分组" }];
  return [{ label: "未分组" }, ...listProjectGroups(currentProjectTree()).map((item) => ({ id: item.id, label: item.label }))];
}

export function removeProject(dir: string): void {
  if (!state.status || !confirm(`从项目列表移除 ${dir}？不会删除任何文件。`)) return;
  void act(() => editConfig((config) => ({ workspaces: config.workspaces.filter((other) => other !== dir) })));
}

export async function addShareRoot(): Promise<void> {
  const dir = await window.cage.pickDirectory();
  if (!dir || !state.status) return;
  if (
    !confirm(
      `将 ${dir} 设为共享根目录后，虚拟机可以读写其下全部内容，包括未添加为项目的目录。之后在该目录下新增项目无需重启。继续？`,
    )
  ) {
    return;
  }
  await act(() => editConfig((config) => ({ shareRoots: [...(config.shareRoots ?? []), dir] })));
}

export function removeShareRoot(dir: string): void {
  if (!state.status || !confirm(`不再把 ${dir} 作为共享根目录？不会删除任何文件。移除后会自动重启虚拟机以收回访问。`)) return;
  void act(() => editConfig((config) => ({ shareRoots: (config.shareRoots ?? []).filter((other) => other !== dir) })));
}

export async function addDependency(): Promise<void> {
  const dir = await window.cage.pickDirectory();
  if (!dir || !state.status) return;
  await act(() => editConfig((config) => ({ dependencies: [...(config.dependencies ?? []), dir] })));
}

export async function addCommonDependencies(): Promise<void> {
  if (!state.status) return;
  const current = state.status.config.dependencies ?? [];
  const extra = (state.status.suggestedDependencies ?? []).filter((dir) => !current.includes(dir));
  if (!extra.length) {
    toast("常见依赖目录都已添加，或本机还没有这些缓存");
    return;
  }
  await act(() => editConfig((config) => ({ dependencies: [...new Set([...(config.dependencies ?? []), ...extra])] })));
}

export function removeDependency(dir: string): void {
  if (!state.status || !confirm(`不再把 ${dir} 映射进虚拟机？不会删除任何文件。`)) return;
  void act(() => editConfig((config) => ({ dependencies: (config.dependencies ?? []).filter((other) => other !== dir) })));
}
