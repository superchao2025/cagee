// 会话操作：新建、续接、换工具接手、会话信息，以及历史和回收站的归类。
import { openChat } from "./chatView";
import type { LimitProposal, Status } from "../core/daemon";
import { AGENTS, type Agent } from "../core/gateway/agents";
import { locationName } from "../core/quickActions";
import type { SessionCli } from "../core/sessions";
import type { TerminalInfo } from "../main/terminals";
import { dialog, h, menu, toast, type MenuItem } from "./dom";
import {
  agentInstallLabel,
  agentInstalled,
  agentName,
  canConvert,
  chatOnly,
  displaySessionTitle,
  openContinue,
  openSession,
  post,
  refresh,
  resumeEndedSession,
  sessionKinds,
  show,
  state,
  terminalKinds,
  toolName,
} from "./store";
import { openContinueDialog } from "./terminalView";
import { recordOf, scopeOf } from "./workspaceState";

type SessionRecord = Status["sessions"][number];

const inScope = (session: SessionRecord, scope: string): boolean => scopeOf(session.cwd, session.mcpInstall) === scope;

/** 只有用户删除后的会话才进回收站；重启不会把进行中的会话放进来。 */
export function trashSessions(scope: string): SessionRecord[] {
  return state.status?.sessions.filter((item) => item.open === false && inScope(item, scope)) ?? [];
}

/** 进行中、但当前还没有终端的会话（已停止，或刚重启正在恢复）。 */
export function pendingSessions(scope: string): SessionRecord[] {
  const live = new Set(state.terminals.filter((item) => item.kind === "session").map((item) => item.sessionId));
  return state.status?.sessions.filter((item) => item.open !== false && !live.has(item.id) && inScope(item, scope)) ?? [];
}

/** 快捷按钮或 MCP 安装开的会话。 */
export const isBuiltinRecord = (session: SessionRecord): boolean => !!(session.action ?? session.mcpInstall);

export function isBuiltin(info: TerminalInfo): boolean {
  const record = recordOf(info);
  return !!info.action || (!!record && isBuiltinRecord(record));
}

export const recordTitle = (session: SessionRecord): string => session.title || `${toolName(session.agent, session.cli)} 会话`;

export const terminalTitle = (info: TerminalInfo): string =>
  displaySessionTitle(info.sessionId, info.title) || `新会话${info.account ? ` · ${info.account}` : ""}`;

export function ago(time: number): string {
  const minutes = Math.floor((Date.now() - time) / 60_000);
  if (minutes < 1) return "刚刚";
  if (minutes < 60) return `${minutes} 分钟`;
  if (minutes < 24 * 60) return `${Math.floor(minutes / 60)} 小时`;
  return `${Math.floor(minutes / 1440)} 天`;
}

/** 新对话和各工具的终端会话；只用 Cagemate 对话时直接打开新对话。对话用到的适配器在发第一条消息时安装。 */
export function newSessionMenu(anchor: HTMLElement, cwd: string): void {
  if (!sessionKinds().length) {
    menu(anchor, [{ label: "请先添加账号", action: () => show("settings", { settingsTab: "accounts" }) }]);
    return;
  }
  if (chatOnly()) {
    openChat(cwd);
    return;
  }
  menu(anchor, [
    { label: "新对话", action: () => openChat(cwd) },
    ...terminalKinds().map(({ agent, cli }) => ({
      label: `新建 ${toolName(agent, cli)} 终端会话`,
      action: () => openSession(agent, cwd, undefined, undefined, cli),
    })),
  ]);
}

export interface SessionRef {
  id: string;
  agent: Agent;
  cli?: SessionCli;
  cwd: string;
}

/** 续接（会话没在运行时）和换工具接手。 */
export function sessionItems(session: SessionRef, live?: TerminalInfo): MenuItem[] {
  const items: MenuItem[] = [];
  if (chatOnly() && canConvert(state.status?.sessions.find((item) => item.id === session.id))) {
    return [{ label: "转为对话继续", action: () => openSession(session.agent, session.cwd, session.id, undefined, session.cli) }];
  }
  if (!live || !live.running) {
    const ready = agentInstalled(session.agent);
    items.push({
      label: ready ? "续接" : `续接（${agentInstallLabel(session.agent) || "未安装"}）`,
      action: () => (live ? resumeEndedSession(live) : openSession(session.agent, session.cwd, session.id, undefined, session.cli)),
      disabled: !ready,
    });
  }
  for (const agent of AGENTS.filter((item) => item !== session.agent && agentInstalled(item))) {
    items.push({ label: `用 ${agentName[agent]} 继续`, action: () => void continueWith(agent, session, live) });
  }
  return items;
}

/** 弹出与额度耗尽相同的确认框；确认后停止原会话再接手。 */
async function continueWith(other: Agent, session: SessionRef, live?: TerminalInfo): Promise<void> {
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
  session: SessionRef,
  live?: TerminalInfo,
): Promise<void> {
  const record = state.status?.sessions.find((item) => item.id === session.id);
  const history = record?.open === false;
  if (live) {
    window.cagemate.terminals.stop(live.id);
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

function formatTime(value?: number): string {
  return value ? new Date(value).toLocaleString() : "—";
}

function sessionStatus(info: TerminalInfo, stopped?: boolean): string {
  if (info.limit) return "等待确认如何继续";
  if (info.limitWait) return "等待原账号额度恢复";
  if (info.busy) return "正在执行";
  if (info.running) return "已打开，空闲";
  if (stopped) return "已停止";
  return "已结束";
}

function accountLabel(info: TerminalInfo, accountId?: string): string {
  const account = state.status?.accounts.find((item) => item.id === (info.accountId || accountId));
  if (!account) return info.account || "—";
  const extra = [account.email, account.identity].find((value) => value && value.toLowerCase() !== account.name.toLowerCase());
  return extra ? `${account.name} · ${extra}` : account.name;
}

const fact = (label: string, value: string): HTMLElement[] => [
  h("dt", { textContent: label }),
  h("dd", { textContent: value || "—" }),
];

export function showSessionInfo(info: TerminalInfo): void {
  const record = recordOf(info);
  const body = h(
    "dl",
    { class: "facts" },
    ...fact("名称", displaySessionTitle(info.sessionId, info.title) || "未命名会话"),
    ...fact("工具", toolName(info.agent, info.cli ?? record?.cli)),
    ...fact("当前账号", accountLabel(info, record?.accountId)),
    ...fact("项目", locationName(info.cwd || record?.cwd || "")),
    ...fact("状态", sessionStatus(info, record?.stopped)),
    ...fact("创建时间", formatTime(record?.createdAt)),
    ...fact("最近更新", formatTime(record?.updatedAt)),
    ...fact("会话 ID", info.sessionId || record?.id || ""),
    ...(record?.nativeId && record.nativeId !== record.id ? fact("原生会话 ID", record.nativeId) : []),
    ...(record?.chainId ? fact("接力链", record.chainId) : []),
  );
  const close = dialog("会话信息", body, [h("button", { type: "button", class: "primary", textContent: "关闭", onclick: () => close() })]);
  document.querySelector(".dialog")?.classList.add("session-info-dialog");
}
