// 界面状态与操作：侧栏和各页面都经由这里读写。
import type { LimitChoice, Status } from "../core/daemon";
import type { Agent } from "../core/gateway/agents";
import type { SessionCli } from "../core/sessions";
import type { TerminalInfo } from "../main/terminals";
import { toast } from "./dom";

export type View = "home" | "terminal" | "browser" | "files" | "network" | "vm" | "settings" | "history";
export type SettingsTab = "claude" | "cursor" | "codex" | "network" | "session" | "projects" | "dependencies" | "devices" | "vm";

export const state = {
  status: undefined as Status | undefined,
  terminals: [] as TerminalInfo[],
  view: "home" as View,
  terminalId: "",
  split: false,
  settingsTab: "claude" as SettingsTab,
  rate: { up: 0, down: 0 },
};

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

export async function refresh(): Promise<void> {
  try {
    state.status = await window.cage.api<Status>("GET", "/status");
  } catch {
    state.status = undefined;
    changed();
    return;
  }
  const now = Date.now();
  const { up, down } = state.status.traffic;
  if (traffic && now - traffic.at >= 500) {
    const seconds = (now - traffic.at) / 1000;
    state.rate = { up: Math.max(0, up - traffic.up) / seconds, down: Math.max(0, down - traffic.down) / seconds };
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
    show("terminal", { terminalId: id, split: false });
  } catch (err) {
    toast((err as Error).message);
  }
}

/** 已结束但仍留在列表里的会话：重新接入原终端，保留之前的输出。 */
export function resumeEndedSession(info: TerminalInfo): void {
  if (info.kind !== "session" || !info.sessionId || info.running) {
    show("terminal", { terminalId: info.id, split: false });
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
  void window.cage.terminals.reconnect(info.id).then((ok) => {
    if (!ok) toast("这个会话当前不能续接");
  }).catch((err: Error) => toast(err.message));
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
  void openTerminal({ kind: "session", agent, cli: launch, cwd, resume, from });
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
    (t) => t.kind === "login" && t.agent === agent && t.cli === cli && t.account === account && t.running,
  );
  if (running) show("terminal", { terminalId: running.id, split: false });
  else void openTerminal({ kind: "login", agent, cli, account });
}

export function closeTerminal(info: TerminalInfo): void {
  if (info.running && !confirm(info.kind === "login" ? "结束登录流程？" : "删除这个会话？之后可以从历史里续接。")) return;
  window.cage.terminals.close(info.id);
  if (state.terminalId === info.id) show("home", { terminalId: "", split: false });
}

export function closeOpenSession(session: { id: string; agent: Agent; cwd: string }): void {
  const live = state.terminals.find((item) => item.kind === "session" && item.sessionId === session.id);
  if (live) {
    closeTerminal(live);
    return;
  }
  if (!confirm("删除这个会话？之后可以从历史里续接。")) return;
  window.cage.terminals.closeSession(session.id);
  void refresh();
}

export async function addProject(): Promise<void> {
  const dir = await window.cage.pickDirectory();
  if (!dir || !state.status) return;
  await act(() => putConfig({ workspaces: [...state.status!.config.workspaces, dir] }));
}

export function removeProject(dir: string): void {
  if (!state.status || !confirm(`从项目列表移除 ${dir}？不会删除任何文件。`)) return;
  void act(() => putConfig({ workspaces: state.status!.config.workspaces.filter((other) => other !== dir) }));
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
  await act(() => putConfig({ shareRoots: [...(state.status!.config.shareRoots ?? []), dir] }));
}

export function removeShareRoot(dir: string): void {
  if (!state.status || !confirm(`不再把 ${dir} 作为共享根目录？不会删除任何文件。移除后会自动重启虚拟机以收回访问。`)) return;
  void act(() => putConfig({ shareRoots: (state.status!.config.shareRoots ?? []).filter((other) => other !== dir) }));
}

export async function addDependency(): Promise<void> {
  const dir = await window.cage.pickDirectory();
  if (!dir || !state.status) return;
  await act(() => putConfig({ dependencies: [...(state.status!.config.dependencies ?? []), dir] }));
}

export async function addCommonDependencies(): Promise<void> {
  if (!state.status) return;
  const current = state.status.config.dependencies ?? [];
  const extra = (state.status.suggestedDependencies ?? []).filter((dir) => !current.includes(dir));
  if (!extra.length) {
    toast("常见依赖目录都已添加，或本机还没有这些缓存");
    return;
  }
  await act(() => putConfig({ dependencies: [...current, ...extra] }));
}

export function removeDependency(dir: string): void {
  if (!state.status || !confirm(`不再把 ${dir} 映射进虚拟机？不会删除任何文件。`)) return;
  void act(() => putConfig({ dependencies: (state.status!.config.dependencies ?? []).filter((other) => other !== dir) }));
}
