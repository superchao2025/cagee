// 左侧栏：浏览器、网络检查、历史会话、账号与设置入口，以及项目和进行中的会话。
import type { Status } from "../core/daemon";
import { AGENTS, type Agent } from "../core/gateway/agents";
import { $, h, icon, iconButton, keyed, menu, toast, type IconName } from "./dom";
import { filesScope, openProjectFiles } from "./filesView";
import {
  addProject,
  agentInstallLabel,
  agentInstalled,
  agentName,
  agentTag,
  toolClass,
  toolName,
  toolTag,
  displaySessionTitle,
  closeOpenSession,
  closeTerminal,
  openContinue,
  openSession,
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

export const inside = (cwd: string, project: string) => cwd === project || cwd.startsWith(`${project}/`);
export const basename = (dir: string) => dir.split("/").filter(Boolean).pop() ?? dir;

export function ago(time: number): string {
  const minutes = Math.floor((Date.now() - time) / 60_000);
  if (minutes < 1) return "刚刚";
  if (minutes < 60) return `${minutes} 分钟`;
  if (minutes < 24 * 60) return `${Math.floor(minutes / 60)} 小时`;
  return `${Math.floor(minutes / 1440)} 天`;
}

/** 只有用户删除后的会话才算历史；重启不会把进行中的会话放进来。 */
export function historySessions(status: Status): Status["sessions"] {
  return status.sessions.filter((item) => item.open === false);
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
  const fallback = info.kind === "login" ? `登录 ${info.account}` : `新会话${info.account ? ` · ${info.account}` : ""}`;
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
        [{ label: info.kind === "login" ? "结束登录" : "删除会话", action: () => closeTerminal(info) }],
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
  for (const agent of AGENTS.filter((item) => item !== session.agent)) {
    const ready = agentInstalled(agent);
    items.push({
      label: ready ? `用 ${agentName[agent]} 继续` : `用 ${agentName[agent]} 继续（${agentInstallLabel(agent) || "未安装"}）`,
      action: () => void continueWith(agent, session, live),
      disabled: !ready,
      title: ready ? "" : `${agentName[agent]} 尚未安装完成`,
    });
  }
  if (ondelete) items.push({ label: "删除会话", action: ondelete });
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

function newSessionMenu(anchor: HTMLElement, cwd: string): void {
  const items: { agent: Agent; cli?: SessionCli }[] = [
    { agent: "claude" },
    { agent: "cursor", cli: "cursor" },
    { agent: "cursor", cli: "grok" },
    { agent: "codex" },
  ];
  menu(
    anchor,
    items.map(({ agent, cli }) => {
      const ready = agentInstalled(agent);
      const name = toolName(agent, cli);
      return {
        label: ready ? `新建 ${name} 会话` : `新建 ${name} 会话（${agentInstallLabel(agent) || "未安装"}）`,
        action: () => openSession(agent, cwd, undefined, undefined, cli),
        disabled: !ready,
        title: ready ? "" : `${agentName[agent]} 尚未安装完成`,
      };
    }),
  );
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

function project(dir: string): HTMLElement {
  const open = !collapsed.has(dir);
  const live = state.terminals.filter((t) => t.kind === "session" && inside(t.cwd, dir));
  const pending = state.status ? pendingSessions(state.status, dir) : [];
  const rows = [...live.map(liveRow), ...pending.map(pendingRow)];

  const head = h(
    "div",
    {
      class: filesScope() === dir ? "row project active" : "row project",
      title: dir,
      onclick: () => openProjectFiles(dir),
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
    h("span", { class: "label", textContent: basename(dir) }),
    h(
      "span",
      { class: "actions" },
      iconButton("plus", "新建会话", (event) => newSessionMenu(event.currentTarget as HTMLElement, dir)),
      iconButton("trash", "移除项目", () => removeProject(dir)),
    ),
  );

  return h(
    "div",
    { class: "project-group" },
    head,
    ...(open
      ? [...rows, !rows.length && h("div", { class: "empty", textContent: "暂无会话" })].filter(
          (node): node is HTMLElement => !!node,
        )
      : []),
  );
}

export function renderSidebar(): void {
  const { status } = state;
  const unlogged = status?.accounts.some((a) => a.loggedIn) === false;
  const historyCount = status ? historySessions(status).length : 0;
  keyed($("nav"), [state.view, unlogged, historyCount, filesScope()], () => [
    navItem("globe", "浏览器", state.view === "browser", () => show("browser")),
    navItem("shield", "网络检查", state.view === "network", () => show("network")),
    navItem("chip", "虚拟机", state.view === "vm", () => show("vm")),
    navItem("clock", "历史会话", state.view === "history", () => show("history"), historyCount ? String(historyCount) : ""),
    navItem("user", "账号与设置", state.view === "settings", () => show("settings"), unlogged ? "未登录" : ""),
  ]);

  const logins = state.terminals.filter((t) => t.kind === "login");
  keyed(
    $("projects"),
    [status?.config.workspaces, status?.sessions, state.terminals, state.view, state.terminalId, [...collapsed], filesScope()],
    () => [
      logins.length > 0 && h("div", { class: "section-label" }, "账号登录"),
      ...logins.map(liveRow),
      h("div", { class: "section-label" }, "项目", iconButton("plus", "添加项目", () => void addProject())),
      ...(status?.config.workspaces.map((dir) => project(dir)) ?? []),
      !status?.config.workspaces.length &&
        h("button", { type: "button", class: "show-more", textContent: "添加项目目录", onclick: () => void addProject() }),
    ],
  );

}
