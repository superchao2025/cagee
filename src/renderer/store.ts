// 界面状态与操作：侧栏和各页面都经由这里读写。
import type { ConvertResult } from "../core/chatImport";
import { CONFIG_CONFLICT, CONFIG_RETRIES } from "../core/configRevision";
import type { LimitChoice, Status } from "../core/daemon";
import type { Agent } from "../core/gateway/agents";
import {
  addProjectGroup,
  groupIdOfProject,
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
import {
  ACTION_TITLE,
  followUpInput,
  GENERAL_AGENT_DIR,
  GIT_TASKS,
  isDeployAction,
  locationName,
  quickTaskOf,
  sessionTitle,
  type DeployTarget,
  type QuickAction,
} from "../core/quickActions";
import type { SessionCli } from "../core/sessions";
import type { TerminalInfo } from "../main/terminals";
import { askConfirm, askText, dialog, dropdown, h, toast } from "./dom";
import { tabId } from "../core/workspaceTabs";
import { adoptConvertedTabs, keepConvertedTabs, persistWorkspace, revealTab, revealTerminal, scopeOf, workspace } from "./workspaceState";

/** login 是账号登录：只显示虚拟机浏览器，登录终端在后台。 */
export type View = "home" | "workspace" | "login" | "browser" | "network" | "vm" | "settings";
export type SettingsTab = "accounts" | "network" | "session" | "quick" | "mcp" | "projects" | "devices" | "vm" | "appearance";

export const state = {
  status: undefined as Status | undefined,
  terminals: [] as TerminalInfo[],
  view: "home" as View,
  terminalId: "",
  split: false,
  settingsTab: "accounts" as SettingsTab,
  /** 打开账号页后要定位到的工具。 */
  accountsFocus: undefined as Agent | undefined,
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

/** 打开账号页并定位到某个工具。 */
export function showAccounts(agent: Agent, patch: Partial<typeof state> = {}): void {
  show("settings", { ...patch, settingsTab: "accounts", accountsFocus: agent });
}

export const isOpen = () => state.status?.gate.mode === "open";

/** 这两个页面需要为当前终端建立画面并同步尺寸。 */
export const terminalVisible = (): boolean => state.view === "workspace" || state.view === "login";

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

/** 设置为只用 Cagemate 对话时，新建入口不再提供终端会话，已有的终端会话转成对话。 */
export const chatOnly = (): boolean => state.status?.config.sessionTypes === "chat";

type StoredRecord = Status["sessions"][number];

/** 内置任务依赖终端里的参数和权限，不转换。 */
export const canConvert = (record: StoredRecord | undefined): record is StoredRecord => !!record && !record.action && !record.mcpInstall;

export const convertibleSessions = (): StoredRecord[] => state.status?.sessions.filter((item) => item.open !== false && canConvert(item)) ?? [];

export const conversion = { running: false, failed: [] as ConvertResult["failed"] };

/** 把全部进行中的终端会话转成对话。 */
export async function convertAllSessions(): Promise<void> {
  if (conversion.running) return;
  const shown = new Set([
    ...state.terminals.filter((item) => item.kind === "session").map((item) => item.sessionId),
    ...convertibleSessions().filter((item) => !item.stopped).map((item) => item.id),
  ]);
  keepConvertedTabs(shown);
  conversion.running = true;
  conversion.failed = [];
  changed();
  try {
    const result = await window.cagemate.chats.convert();
    conversion.failed = result.failed;
    state.status = await window.cagemate.api<Status>("GET", "/status").catch(() => state.status);
    adoptConvertedTabs();
    persistWorkspace();
    const count = new Set(result.converted.map((item) => item.chainId)).size;
    if (result.failed.length) toast(`已转换 ${count} 个对话，${result.failed.length} 个会话没有转换成功`);
    else if (count) toast(`已转换为 ${count} 个 Cagemate 对话`);
  } catch (err) {
    toast((err as Error).message);
  } finally {
    keepConvertedTabs();
    conversion.running = false;
    await refresh();
  }
}

/** 只用对话时续接终端会话：先转成对话再打开。 */
async function resumeAsChat(record: StoredRecord, confirmed: boolean): Promise<void> {
  if (!state.status?.vm.running) {
    toast("请先启动环境，再打开这个会话");
    show("network");
    return;
  }
  if (!confirmed) {
    const lines = [...(record.title ? [`会话：${record.title}`] : []), `项目：${locationName(record.cwd)}`, "会把这个终端会话转成 Cagemate 对话，之前的记录保留。"];
    if (!(await askConfirm("转为对话继续", lines, "转换并打开"))) return;
  }
  try {
    const result = await window.cagemate.chats.convert(record.id);
    if (result.failed[0]) throw new Error(result.failed[0].error);
    const done = result.converted[0];
    if (!done) throw new Error("这个会话没有可继续的记录");
    await refresh();
    const scope = scopeOf(done.cwd);
    if (scope) revealTab(scope, tabId("chat", done.chainId));
    show("workspace", { terminalId: "", split: false });
  } catch (err) {
    toast((err as Error).message);
  }
}

const convertsOnResume = (id?: string): StoredRecord | undefined => {
  const record = chatOnly() && id ? state.status?.sessions.find((item) => item.id === id) : undefined;
  return canConvert(record) ? record : undefined;
};

/** 可以新建终端会话的工具。 */
export const terminalKinds = (): { agent: Agent; cli?: SessionCli }[] =>
  chatOnly() ? [] : sessionKinds().filter(({ agent }) => agentInstalled(agent));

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
  const status = await window.cagemate.api<Status>("GET", "/status").catch(() => undefined);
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

export const post = <T = unknown>(route: string, body?: unknown) => window.cagemate.api<T>("POST", route, body);
export const putConfig = (patch: unknown) => window.cagemate.api("PUT", "/config", patch);

/** 列表类配置要在最新值上改写；别处抢先改过时重新读取再改。 */
export async function editConfig(build: (config: Status["config"]) => Partial<Status["config"]>): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    const status = await window.cagemate.api<Status>("GET", "/status");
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

async function openTerminal(request: Omit<TerminalRequest, "cols" | "rows">, focus = true): Promise<string | undefined> {
  try {
    const id = await window.cagemate.terminals.open({ ...request, cols: 120, rows: 32 });
    // 快捷任务默认不抢当前画面。
    if (focus) revealOpened(id, request);
    return id;
  } catch (err) {
    toast((err as Error).message);
    return undefined;
  }
}

/** 切到刚打开的终端；它可能还没出现在终端列表里。 */
function revealOpened(id: string, request: Omit<TerminalRequest, "cols" | "rows">): void {
  const scope = request.cwd ? scopeOf(request.cwd, !!request.mcpInstall) : undefined;
  if (request.kind === "login" || !scope) {
    show("login", { terminalId: id, split: false });
    return;
  }
  // 续接之前收起过的会话要重新显示。
  if (request.resume) workspace.hidden.delete(tabId("agent", request.resume));
  revealTab(scope, tabId("agent", id));
  show("workspace", { terminalId: id, split: false });
}

export function focusTerminal(info: TerminalInfo): void {
  if (info.kind === "login") {
    show("login", { terminalId: info.id, split: false });
    return;
  }
  revealTerminal(info);
  show("workspace", { terminalId: info.id, split: false });
}

/** 续接需要网络放行和可用账号；不满足时提示并跳到对应页面。 */
function canReconnect(info: TerminalInfo): boolean {
  if (!requireOpen(info.agent)) return false;
  if (info.cli === "grok") {
    if (!state.status?.accounts.some((a) => a.agent === "cursor")) {
      toast("还没有 Cursor 账号，请先添加账号后再启动 Grok");
      showAccounts("cursor");
      return false;
    }
  } else if (!state.status?.accounts.some((a) => a.agent === info.agent && a.loggedIn)) {
    toast(`还没有已登录的 ${agentName[info.agent]} 账号，请先添加并登录`);
    showAccounts(info.agent);
    return false;
  }
  return true;
}

async function reconnect(id: string): Promise<void> {
  if (!(await window.cagemate.terminals.reconnect(id))) toast("这个会话当前不能续接");
}

/** 续接条上的按钮：点击本身就是确认。 */
export function reconnectSession(info: TerminalInfo): void {
  const record = convertsOnResume(info.sessionId);
  if (record) return void resumeAsChat(record, true);
  if (!canReconnect(info)) return;
  focusTerminal(info);
  void reconnect(info.id).catch((err: Error) => toast(err.message));
}

/** 已结束但仍留在列表里的会话：重新接入原终端，保留之前的输出。 */
export function resumeEndedSession(info: TerminalInfo): void {
  if (info.kind !== "session" || !info.sessionId || info.running) {
    focusTerminal(info);
    return;
  }
  const record = convertsOnResume(info.sessionId);
  if (record) return void resumeAsChat(record, false);
  if (!canReconnect(info)) return;
  focusTerminal(info);
  // 先切过去让用户看到之前的输出，确认后才重新启动 CLI。
  const title = displaySessionTitle(info.sessionId, info.title);
  void askConfirm("续接会话", [...(title ? [`会话：${title}`] : []), `项目：${locationName(info.cwd)}`, `会启动 ${toolName(info.agent, info.cli)} 续接这个会话。`], "续接")
    .then(async (ok) => {
      if (ok) await reconnect(info.id);
    })
    .catch((err: Error) => toast(err.message));
}

/** 设置页用 Agent 方式添加 MCP：在通用 Agent 里开内置会话，按用户粘贴的说明安装。 */
export function startMcpInstall(text: string): void {
  const status = state.status;
  if (!status) {
    toast("守护进程未连接");
    return;
  }
  const preferred = status.config.quickTasks.agent;
  const agent = hasLogin(preferred) ? preferred : (["claude", "codex", "cursor"] as Agent[]).find((item) => hasLogin(item));
  if (!agent) {
    toast("需要至少一个已登录的工具账号，请先添加并登录");
    showAccounts(preferred);
    return;
  }
  if (!requireOpen(agent)) return;
  void openTerminal({
    kind: "session",
    agent,
    cli: agent === "cursor" ? "cursor" : undefined,
    cwd: GENERAL_AGENT_DIR,
    mcpInstall: text,
  });
}

export function openSession(agent: Agent, cwd: string, resume?: string, from?: string, cli?: SessionCli): void {
  const pending = convertsOnResume(resume);
  if (pending) return void resumeAsChat(pending, false);
  if (!requireOpen(agent)) return;
  const record = resume ? state.status?.sessions.find((item) => item.id === resume) : undefined;
  const launch = cli ?? record?.cli;
  if (launch === "grok") {
    if (!state.status?.accounts.some((a) => a.agent === "cursor")) {
      toast("还没有 Cursor 账号，请先添加账号后再启动 Grok");
      showAccounts("cursor");
      return;
    }
  } else if (!state.status?.accounts.some((a) => a.agent === agent && a.loggedIn)) {
    toast(`还没有已登录的 ${agentName[agent]} 账号，请先添加并登录`);
    showAccounts(agent);
    return;
  }
  const open = () => void openTerminal({ kind: "session", agent, cli: launch, cwd, resume, from });
  // 新建会话要先在下拉菜单里选工具，不再另外确认；续接是单击即启动。
  if (!resume) return open();
  const lines = [...(record?.title ? [`会话：${record.title}`] : []), `项目：${locationName(cwd)}`, `会启动 ${toolName(agent, launch)} 续接这个会话。`];
  void askConfirm("续接会话", lines, "续接").then((ok) => {
    if (ok) open();
  });
}

const launching = new Set<string>();
/** 上次把指令发给某个快捷会话的时间；CLI 启动中还不显示忙碌，短时间内不重复发。 */
const actionSentAt = new Map<string, number>();
const RESEND_AFTER_MS = 20_000;

export const hasLogin = (agent: Agent): boolean => !!state.status?.accounts.some((item) => item.agent === agent && item.loggedIn);

/** 确认后实际执行的动作和部署目标。 */
export interface Confirmed {
  action: QuickAction;
  target?: DeployTarget;
}

/** 部署对话框：选好目标返回，取消返回 undefined。 */
export type ChooseDeploy = () => Promise<Confirmed | undefined>;

export const runnerText = (action: QuickAction): string => {
  const { agent, model } = state.status!.config.quickTasks;
  return `由 ${agentName[agent]}${model ? `（${model}）` : ""} 执行，过程中的命令免确认。`;
};

/** 启动先确认，部署的对话框就是确认；Git 操作要在面板里点按钮，不再确认。取消返回 undefined。 */
async function confirmAction(action: QuickAction, cwd: string, again: boolean, choose?: ChooseDeploy): Promise<Confirmed | undefined> {
  if (choose) return choose();
  if (action !== "start") return { action };
  const note = `${again ? "再次执行：" : ""}会在后台启动项目的服务。`;
  const ok = await askConfirm(ACTION_TITLE[action], [`项目：${cwd}`, note, runnerText(action)], "开始");
  return ok ? { action } : undefined;
}

const actionOf = (info: TerminalInfo): QuickAction | undefined =>
  info.action ?? state.status?.sessions.find((item) => item.id === info.sessionId)?.action;

const isWorking = (info: TerminalInfo): boolean => !!(info.busy || info.limit || info.limitWait);

/** 项目里正在改动仓库的快捷会话；有的话不能再切分支、更新或发起另一个 Git 任务。 */
export function gitWorking(cwd: string): TerminalInfo | undefined {
  return state.terminals.find((t) => {
    const action = actionOf(t);
    return t.kind === "session" && t.running && t.cwd === cwd && !!action && GIT_TASKS.includes(quickTaskOf(action)) && isWorking(t);
  });
}

/**
 * 把部署续接到这个项目已结束的部署会话里；没有可续接的返回 false。
 * 列表里已结束的旧终端先移掉，避免同一个会话出现两行。
 */
async function resumeDeploy(action: QuickAction, cwd: string, agent: Agent, key: string, target?: DeployTarget): Promise<boolean> {
  const record = state.status?.sessions
    .filter((item) => item.open !== false && item.cwd === cwd && item.agent === agent && isDeployAction(item.action))
    .sort((a, b) => b.updatedAt - a.updatedAt)[0];
  if (!record) return false;
  const previous = state.terminals.filter((item) => item.kind === "session" && item.sessionId === record.id);
  const viewing = state.view === "workspace" && previous.some((item) => item.id === state.terminalId);
  for (const info of previous) window.cagemate.terminals.release(info.id);
  actionSentAt.set(key, Date.now());
  const id = await openTerminal({ kind: "session", agent, cli: record.cli, cwd, resume: record.id, action, target }, false);
  // 本来就在看这个部署会话时，接到新终端上，避免画面落空。
  if (viewing && id) revealOpened(id, { kind: "session", agent, cwd, resume: record.id });
  return true;
}

/**
 * 项目快捷按钮：已有运行中的同类会话就复用，空闲的再发一次指令；否则新开一个。
 * 不切换当前画面。各部署目标算同一类，一个项目的部署都在一个会话里，部署中不能再发起。
 */
export async function runAction(action: QuickAction, cwd: string, choose?: ChooseDeploy): Promise<void> {
  if ((isDeployAction(action) || action === "push") && state.status && !state.status.config.hostBridge.hostBuild) {
    toast(`${action === "push" ? "推送" : "部署"}需要先开启“在 Mac 上编译和安装”`);
    show("settings", { settingsTab: "devices" });
    return;
  }
  if (!state.status) {
    toast("守护进程未连接");
    return;
  }
  const task = quickTaskOf(action);
  const key = `${task}\n${cwd}`;
  // 工具和模型只按设置执行；设置页只能选可用的工具。
  const { agent } = state.status.config.quickTasks;
  const other = GIT_TASKS.includes(task) ? gitWorking(cwd) : undefined;
  if (other && quickTaskOf(actionOf(other)!) !== task) {
    toast(`“${sessionTitle(actionOf(other)!)}”的会话还在进行中，完成后再操作`);
    return;
  }
  const active = state.terminals.filter((t) => {
    const previous = actionOf(t);
    return t.kind === "session" && t.running && t.cwd === cwd && !!previous && quickTaskOf(previous) === task;
  });
  const working = active.find(isWorking);
  // 设置里换过工具后，空闲的旧会话不再复用。
  const running = working ?? active.find((t) => t.agent === agent);
  if (running) {
    if (working || Date.now() - (actionSentAt.get(key) ?? 0) < RESEND_AFTER_MS) {
      toast(task === "deploy" ? "正在部署，完成后才能重新部署" : `“${sessionTitle(action)}”的会话还在进行中`);
      return;
    }
    const confirmed = await confirmAction(action, cwd, true, choose);
    if (!confirmed) return;
    // 确认框开着时会话可能已经忙起来了。
    if (state.terminals.some((t) => t.id === running.id && isWorking(t))) {
      toast("会话正在执行，完成后再操作");
      return;
    }
    actionSentAt.set(key, Date.now());
    const { config } = state.status;
    const env = config.k8sEnvs.find((item) => item.id === confirmed.target?.envId);
    const options = {
      prompts: config.quickPrompts,
      target: env && { env, profile: confirmed.target?.profile ?? "" },
      devices: confirmed.target?.devices,
      serials: confirmed.target?.serials,
      app: confirmed.target?.app,
    };
    window.cagemate.terminals.input(running.id, followUpInput(confirmed.action, config.hostBridge.hostBuild, options));
    // 文本和回车分开发送，避免被当成粘贴。
    await new Promise((resolve) => setTimeout(resolve, 200));
    window.cagemate.terminals.input(running.id, "\r");
    return;
  }
  if (launching.has(key)) return;
  // 设置会自动指向有账号的工具，走到这里说明一个可用账号都没有。
  if (!hasLogin(agent)) {
    toast("快捷任务需要至少一个已登录的工具账号，请先添加并登录");
    showAccounts(agent);
    return;
  }
  if (!requireOpen(agent)) return;
  const confirmed = await confirmAction(action, cwd, false, choose);
  if (!confirmed) return;
  const { target } = confirmed;
  // 确认框被别的对话框顶掉时不会返回结果，所以到这里才占位。
  if (launching.has(key)) return;
  launching.add(key);
  try {
    if (task === "deploy" && (await resumeDeploy(confirmed.action, cwd, agent, key, target))) return;
    actionSentAt.set(key, Date.now());
    await openTerminal({ kind: "session", agent, cli: agent === "cursor" ? "cursor" : undefined, cwd, action: confirmed.action, target }, false);
  } finally {
    launching.delete(key);
  }
}

export function openContinue(choice: LimitChoice, cwd: string, sessionId: string): void {
  if (!requireOpen(choice.agent)) return;
  if (!state.status?.accounts.some((a) => a.agent === choice.agent && a.loggedIn)) {
    toast(`还没有已登录的 ${agentName[choice.agent]} 账号，请先添加并登录`);
    showAccounts(choice.agent);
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
    (t) => t.kind === "login" && t.agent === agent && t.cli === cli && t.account === account && t.running,
  );
  if (running) focusTerminal(running);
  else void openTerminal({ kind: "login", agent, cli, account });
}

export function closeTerminal(info: TerminalInfo): void {
  // 已结束的会话删除同样要确认；只有已结束的登录记录直接移除。
  if ((info.running || info.kind === "session") && !confirm(info.kind === "login" ? "结束登录流程？" : "删除这个会话？之后可以在回收站里续接。")) return;
  window.cagemate.terminals.close(info.id);
  if (state.view === "login" && state.terminalId === info.id) showAccounts(info.agent, { terminalId: "" });
}

export function closeOpenSession(session: { id: string; agent: Agent; cwd: string }): void {
  const live = state.terminals.find((item) => item.kind === "session" && item.sessionId === session.id);
  if (live) {
    closeTerminal(live);
    return;
  }
  if (!confirm("删除这个会话？之后可以在回收站里续接。")) return;
  window.cagemate.terminals.closeSession(session.id);
  void refresh();
}

/** 彻底删除回收站里的会话，连虚拟机内的对话一起去掉。 */
export async function purgeSessions(ids: string[], confirmText?: string): Promise<void> {
  if (!ids.length) return;
  if (confirmText && !confirm(confirmText)) return;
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
  const dir = await window.cagemate.pickDirectory();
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

/** 修改项目显示名称和所在分组。 */
export function editProject(path: string): void {
  if (!state.status) return;
  const tree = currentProjectTree();
  const name = h("input", {
    value: projectAliasOf(tree, path),
    placeholder: "留空则使用目录名",
    maxLength: PROJECT_ALIAS_MAX,
  });
  const choices = projectGroupChoices();
  const group = dropdown(
    groupIdOfProject(tree, path) ?? "",
    choices.map((item) => [item.id ?? "", item.label]),
    undefined,
    choices.length > 8,
  );
  const save = async () => {
    const alias = name.value.trim();
    const groupId = group.value || undefined;
    close();
    await saveProjectTree((next) => moveProjectToGroup(setProjectAlias(next, path, alias), path, groupId));
  };
  const close = dialog(
    "修改项目",
    h(
      "div",
      { class: "settings-form" },
      h("label", { class: "field" }, h("span", { textContent: "名称" }), name),
      h("label", { class: "field" }, h("span", { textContent: "分组" }), group),
    ),
    [
      h("button", { type: "button", textContent: "取消", onclick: () => close() }),
      h("button", { type: "button", class: "primary", textContent: "保存", onclick: () => void save() }),
    ],
  );
  name.focus();
  name.select();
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

export async function addDependency(): Promise<void> {
  const dir = await window.cagemate.pickDirectory();
  if (!dir || !state.status) return;
  if (state.status.config.hostBridge.hostBuild && state.status.suggestedDependencies?.includes(dir)) {
    toast("这个目录已经自动挂载");
    return;
  }
  await act(() => editConfig((config) => ({ dependencies: [...(config.dependencies ?? []), dir] })));
}

export function removeDependency(dir: string): void {
  if (!state.status || !confirm(`不再把 ${dir} 映射进虚拟机？不会删除任何文件。`)) return;
  void act(() => editConfig((config) => ({ dependencies: (config.dependencies ?? []).filter((other) => other !== dir) })));
}
